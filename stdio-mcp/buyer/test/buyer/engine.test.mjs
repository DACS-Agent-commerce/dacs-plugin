import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createBuyer, captureOffer, createMemoryStore} from '../../src/engine.mjs';
import {createFixtureSeller, createLoopbackSeller, fixtureOffer} from '../helpers/fixture-seller.mjs';
import {createOfflineWallet} from '../helpers/simulated-wallet.mjs';

// Ported from the prototype's two-call API (request/confirm) to the WF-3
// single dacs_buy flow: buy() = Approval 1 (Start) then Approval 2 (Pay).
const C = {listingId: 'fixture-report', version: 1, seller: 'fixture-seller'};
const yes = async () => true;
const startCalls = w => w.calls.filter(c => c.step === 'start').length;
const payCalls = w => w.calls.filter(c => c.step !== 'start').length;

test('unknown Pay outcome stays held: resume cannot call the wallet again', async () => {
  const wallet = createOfflineWallet(); wallet.purchase = async (...args) => {wallet.calls.push({args}); throw Error('synthetic_unknown');};
  const buyer = createBuyer({wallet, seller: createFixtureSeller()});
  await assert.rejects(buyer.buy(C, yes), /synthetic_unknown/);
  const [{purchaseId}] = await buyer.list();
  assert.equal((await buyer.status(purchaseId)).status, 'wallet_outcome_unknown');
  await assert.rejects(buyer.resume(purchaseId, yes), /payment_outcome_unknown_reconcile/);
  assert.equal(startCalls(wallet), 1); assert.equal(payCalls(wallet), 1);
});
test('unknown Start outcome never pays and cannot be resumed', async () => {
  const wallet = createOfflineWallet(); wallet.start = async (...args) => {wallet.calls.push({step: 'start', args}); throw Error('synthetic_unknown');};
  const buyer = createBuyer({wallet, seller: createFixtureSeller()});
  await assert.rejects(buyer.buy(C, yes), /synthetic_unknown/);
  const [{purchaseId}] = await buyer.list();
  assert.equal((await buyer.status(purchaseId)).status, 'start_outcome_unknown');
  await assert.rejects(buyer.resume(purchaseId, yes), /start_outcome_unknown_reconcile/);
  assert.equal(startCalls(wallet), 1); assert.equal(payCalls(wallet), 0);
});
test('a Start receipt that does not verify is never treated as anchored and never pays', async () => {
  const wallet = createOfflineWallet(), real = wallet.start;
  wallet.start = async (...args) => ({...(await real(...args)), actualFeeOs: '1'}); // simulated seam must report zero fee
  const buyer = createBuyer({wallet, seller: createFixtureSeller()});
  await assert.rejects(buyer.buy(C, yes), /invalid_simulated_start_receipt/);
  const [{purchaseId}] = await buyer.list();
  assert.equal((await buyer.status(purchaseId)).status, 'start_outcome_unknown');
  assert.equal(payCalls(wallet), 0);
});
for (const entry of ['delegation', 'identityPresentation', 'agreementSignature', 'agreementAnchor']) {
  test(`mixed Start disposition in ${entry} holds the purchase before Approval 2 and Pay`, async () => {
    const wallet = createOfflineWallet(), start = wallet.start;
    wallet.start = async (...args) => {
      const mixed = await start(...args);
      mixed.writes[entry] = entry === 'agreementAnchor'
        ? {state: 'included', transactionHash: 'ab'.repeat(32)}
        : {state: 'done', signature: Buffer.alloc(64).toString('base64url')};
      return mixed;
    };
    let approvals = 0;
    const buyer = createBuyer({wallet, seller: createFixtureSeller()});
    await assert.rejects(buyer.buy(C, async () => {approvals++; return true;}), /invalid_simulated_start_receipt/);
    const [{purchaseId}] = await buyer.list();
    assert.equal((await buyer.status(purchaseId)).status, 'start_outcome_unknown');
    await assert.rejects(buyer.resume(purchaseId, yes), /start_outcome_unknown_reconcile/);
    assert.equal(approvals, 1);
    assert.equal(startCalls(wallet), 1);
    assert.equal(payCalls(wallet), 0);
  });
}
test('Approval 1 declined: no wallet call at all', async () => {
  const wallet = createOfflineWallet(), buyer = createBuyer({wallet, seller: createFixtureSeller()});
  await assert.rejects(buyer.buy(C, async () => false), /first_approval_declined/);
  assert.equal(wallet.calls.length, 0);
});
test('Approval 2 declined: Start ran, Pay never called, and resume asks again', async () => {
  const wallet = createOfflineWallet(), buyer = createBuyer({wallet, seller: createFixtureSeller()});
  await assert.rejects(buyer.buy(C, async step => step === 1), /second_approval_declined/);
  const [{purchaseId}] = await buyer.list();
  assert.equal(startCalls(wallet), 1); assert.equal(payCalls(wallet), 0);
  assert.equal((await buyer.status(purchaseId)).anchor.state, 'simulated');
});
test('wallet sees zero calls before Approval 1 and exactly one Start call before Approval 2', async () => {
  const wallet = createOfflineWallet(), buyer = createBuyer({wallet, seller: createFixtureSeller()}), seen = [];
  const done = await buyer.buy(C, async (step, card) => {seen.push([step, wallet.calls.length, card.intent?.writes?.length ?? null]); return true;});
  assert.deepEqual(seen.map(([s, n]) => [s, n]), [[1, 0], [2, 1]]);
  assert.equal(seen[0][2], 4, 'Approval 1 shows the four writes');
  assert.equal(done.status, 'simulated_complete'); assert.equal(done.actualSpendOs, '0');
});
test('expiry before Approval 2 refuses before any Pay call', async () => {
  let now = Date.now(); const wallet = createOfflineWallet();
  const buyer = createBuyer({wallet, now: () => now, seller: createFixtureSeller(fixtureOffer(now))});
  await assert.rejects(buyer.buy(C, async step => {if (step === 2) now += 300_001; return true;}), /Approval expired; run prepare again/);
  assert.equal(payCalls(wallet), 0);
});
test('expiry during Approval 1 refuses before any wallet call', async () => {
  let now = Date.now(); const wallet = createOfflineWallet();
  const buyer = createBuyer({wallet, now: () => now, seller: createFixtureSeller(fixtureOffer(now))});
  await assert.rejects(buyer.buy(C, async () => {now += 300_001; return true;}), /Approval expired; run prepare again/);
  assert.equal(wallet.calls.length, 0);
});
test('duplicate dacs_buy for the same listing cannot start a second approval flow', async () => {
  const wallet = createOfflineWallet(), buyer = createBuyer({wallet, seller: createFixtureSeller()});
  let release; const gate = new Promise(r => release = r);
  const first = buyer.buy(C, async step => {if (step === 1) await gate; return true;});
  await new Promise(r => setImmediate(r));
  await assert.rejects(buyer.buy(C, yes), /purchase_in_progress/);
  release(); assert.equal((await first).status, 'simulated_complete');
  assert.equal(startCalls(wallet), 1); assert.equal(payCalls(wallet), 1);
});
test('price drift between approvals refuses Pay with no Pay call', async () => {
  const offer = fixtureOffer(), wallet = createOfflineWallet();
  const buyer = createBuyer({wallet, seller: {list: async () => [offer], quote: async () => offer}});
  await assert.rejects(buyer.buy(C, async step => {if (step === 2) offer.price.amount = '2'; return true;}), /quote_changed/);
  assert.equal(startCalls(wallet), 1); assert.equal(payCalls(wallet), 0);
});
test('purchase state persists through the store and a new engine reads it', async () => {
  const store = createMemoryStore(), wallet = createOfflineWallet();
  const done = await createBuyer({wallet, store, seller: createFixtureSeller()}).buy(C, yes);
  const other = createBuyer({wallet: createOfflineWallet(), store, seller: createFixtureSeller()});
  const s = await other.status(done.purchaseId);
  assert.equal(s.status, 'simulated_complete'); assert.equal(s.receipt.actualSpendOs, '0');
  assert.equal((await other.list()).length, 1);
});
test('resume after an anchored Start pays once and only once', async () => {
  const store = createMemoryStore(), wallet = createOfflineWallet(), seller = createFixtureSeller(); // same seller across the restart
  await assert.rejects(createBuyer({wallet, store, seller}).buy(C, async step => step === 1), /second_approval_declined/);
  const [{purchaseId}] = await store.listPurchases();
  const fresh = createBuyer({wallet, store, seller});
  assert.equal((await fresh.resume(purchaseId, yes)).status, 'simulated_complete');
  assert.equal((await fresh.resume(purchaseId, yes)).status, 'simulated_complete');
  assert.equal(startCalls(wallet), 1); assert.equal(payCalls(wallet), 1);
});
test('unknown purchase id is refused', async () => {
  await assert.rejects(createBuyer({wallet: createOfflineWallet(), seller: createFixtureSeller()}).status('00000000-0000-4000-8000-000000000000'), /unknown_purchase/);
});
test('no live wallet injection or remote fixture endpoint', () => {
  assert.throws(() => createBuyer({wallet: {mode: 'live'}}), /live_wallet_adapter_held/);
  for (const url of ['https://example.com', 'http://localhost:80', 'http://127.0.0.1/a', ['http://user', 'pass@127.0.0.1'].join(':'), 'http://127.0.0.1/?x=1']) {
    assert.throws(() => createLoopbackSeller(url), /fixture_url_refused/);
  }
});
test('store without the PurchaseStore API is refused', () => {
  assert.throws(() => createBuyer({store: {}, wallet: createOfflineWallet(), seller: createFixtureSeller()}), /purchase_store_invalid/);
});
for (const amount of ['0','-1','1e0','1.0','1.0000000001','4','01',1,true]) test(`invalid/unsupported price ${JSON.stringify(amount)}`, () => {
  const now = Date.now(), offer = fixtureOffer(now); offer.price.amount = amount;
  assert.throws(() => captureOffer(offer, offer.listingId, now));
});
test('quote result and the purchase do not share mutable terms', async () => {
  const wallet = createOfflineWallet(), buyer = createBuyer({wallet, seller: createFixtureSeller()});
  const q = await buyer.quote(C); q.terms.price.amount = '2'; q.terms.payee = 'tampered';
  const done = await buyer.buy(C, async (step, card) => {card.terms.payee = 'tampered'; return true;});
  assert.equal(done.terms.payee, 'fixture-payee'); assert.equal(done.receipt.amount, '1');
});
test('default fixture renews after five minutes; an old purchase expires, a new one completes', async () => {
  let now = Date.now(); const wallet = createOfflineWallet();
  const seller = createFixtureSeller(undefined, {now: () => now});
  const buyer = createBuyer({wallet, seller, now: () => now});
  const q1 = await buyer.quote(C);
  await assert.rejects(buyer.buy(C, async step => {if (step === 2) now += 300_001; return true;}), /Approval expired|quote_changed/);
  assert.equal(payCalls(wallet), 0);
  const q2 = await buyer.quote(C); assert.ok(q2.terms.expiresAt > q1.terms.expiresAt);
  assert.equal((await buyer.buy(C, yes)).status, 'simulated_complete'); assert.equal(payCalls(wallet), 1);
});

test('100 concurrent purchases reserve session slots before Listing reads; refusal has no wallet effects',async()=>{
  const wallet=createOfflineWallet(), buyer=createBuyer({wallet, seller: createFixtureSeller()});
  const outcomes=await Promise.allSettled(Array.from({length:101},(_,i)=>buyer.buy({...C,version:i+1},async()=>false)));
  assert.equal(outcomes.filter(r=>r.reason?.message==='session_purchase_limit').length,1);
  assert.equal(outcomes.filter(r=>r.reason?.message==='first_approval_declined').length,100);
  assert.equal((await buyer.list()).length,100); assert.equal(wallet.calls.length,0);
});
test('101 concurrent distinct quotes reserve session slots before Listing reads',async()=>{
  const wallet=createOfflineWallet(), buyer=createBuyer({wallet, seller: createFixtureSeller()});
  const outcomes=await Promise.allSettled(Array.from({length:101},(_,i)=>buyer.quote({...C,version:i+1})));
  assert.equal(outcomes.filter(r=>r.status==='fulfilled').length,100);
  assert.equal(outcomes.filter(r=>r.reason?.message==='session_quote_limit').length,1);
  await buyer.quote({...C,version:1}); // an already-quoted listing stays quotable at the cap
  await assert.rejects(buyer.quote({...C,version:102}),/session_quote_limit/);
  assert.equal(wallet.calls.length,0);
});
test('failed quote reads release their reservation',async()=>{
  let fail=true;
  const fixture=createFixtureSeller();
  const buyer=createBuyer({wallet:createOfflineWallet(),seller:{...fixture,quote:async(...args)=>{if(fail)throw Error('read_failed');return fixture.quote(...args);}}});
  await Promise.allSettled(Array.from({length:101},(_,i)=>buyer.quote({...C,version:i+1})));
  fail=false;
  const outcomes=await Promise.allSettled(Array.from({length:101},(_,i)=>buyer.quote({...C,version:i+1})));
  assert.equal(outcomes.filter(r=>r.status==='fulfilled').length,100);
});
test('failed Listing reads release pending session slots',async()=>{
  let fail=true;
  const fixture=createFixtureSeller(), wallet=createOfflineWallet();
  const buyer=createBuyer({wallet,seller:{...fixture,quote:async(...args)=>{if(fail)throw Error('read_failed');return fixture.quote(...args);}}});
  for(let i=0;i<101;i++) await assert.rejects(buyer.buy(C,async()=>false),/read_failed/);
  fail=false; await assert.rejects(buyer.buy(C,async()=>false),/first_approval_declined/);
  assert.equal((await buyer.list()).length,1); assert.equal(wallet.calls.length,0);
});
test('equivalent numeric/string versions cannot open concurrent approval flows',async()=>{
  let release; const wait=new Promise(resolve=>{release=resolve;});
  let reads=0;
  const wallet=createOfflineWallet(), seller=createFixtureSeller();
  const buyer=createBuyer({wallet,seller:{...seller,async quote(id){reads++;await wait;return seller.quote(id);}}});
  const first=buyer.buy(C,async()=>false);
  await assert.rejects(buyer.buy({...C,version:'1'},yes),/invalid_listing_coordinates/);
  await assert.rejects(buyer.buy({...C,version:1},yes),/purchase_in_progress/);
  assert.equal(reads,1); assert.equal(wallet.calls.length,0);
  release(); await assert.rejects(first,/first_approval_declined/);
  assert.equal((await buyer.list()).length,1);
});

test('equivalent seller identities share an in-flight coordinate even with different advisory parameters',async()=>{
  let release,reads=0; const wait=new Promise(resolve=>{release=resolve;});
  const wallet=createOfflineWallet(),seller='did:demos:agent:'+'1'.repeat(64);
  const buyer=createBuyer({wallet,listing:{get:async()=>{reads++;await wait;throw Error('read_failed');}}});
  const first=buyer.buy({...C,seller},async()=>false);
  await assert.rejects(buyer.buy({...C,version:'1',seller:seller+'?foo=bar'},async()=>false),/invalid_listing_coordinates/);
  await assert.rejects(buyer.buy({...C,seller:seller+'?foo=bar'},yes),/invalid_listing_coordinates/);
  await assert.rejects(buyer.buy({...C,seller},yes),/purchase_in_progress/);
  assert.equal(reads,1); release(); await assert.rejects(first,/read_failed/);
  assert.equal(wallet.calls.length,0); assert.equal((await buyer.list()).length,0);
});

// A store whose savePurchase throws for the listed statuses (journal lock held, disk full, ...).
function failingStore(failOn) {
  const inner = createMemoryStore();
  return {...inner, async savePurchase(id, record) { if (failOn.includes(record.status)) throw Error('synthetic_store_failure'); return inner.savePurchase(id, record); }};
}
test('a paid purchase whose final save fails is never relabelled pay_refused or paid again', async () => {
  const store = failingStore(['simulated_complete']), wallet = createOfflineWallet(), seller = createFixtureSeller();
  const buyer = createBuyer({wallet, store, seller});
  await assert.rejects(buyer.buy(C, yes), /synthetic_store_failure/);
  const [{purchaseId, record}] = await store.listPurchases();
  assert.equal(record.status, 'wallet_outcome_unknown', 'the durable record is the one saved before the seam');
  const view = await buyer.status(purchaseId);
  assert.deepEqual([view.status, view.receipt, view.actualSpendOs], ['wallet_outcome_unknown', null, '0']);
  for (const key of Object.keys(view).filter(key => key !== 'intent' && Object.hasOwn(record, key))) assert.deepEqual(view[key], record[key], key);
  await assert.rejects(buyer.resume(purchaseId, yes), /payment_outcome_unknown_reconcile/);
  await assert.rejects(createBuyer({wallet, store, seller}).resume(purchaseId, yes), /payment_outcome_unknown_reconcile/);
  assert.equal(startCalls(wallet), 1); assert.equal(payCalls(wallet), 1);
});
test('a declined Approval 2 is still pay_refused and resumable', async () => {
  const store = createMemoryStore(), wallet = createOfflineWallet(), seller = createFixtureSeller();
  await assert.rejects(createBuyer({wallet, store, seller}).buy(C, async step => step === 1), /second_approval_declined/);
  const [{purchaseId, record}] = await store.listPurchases();
  assert.equal(record.status, 'pay_refused');
  assert.equal((await createBuyer({wallet, store, seller}).resume(purchaseId, yes)).status, 'simulated_complete');
  assert.equal(payCalls(wallet), 1);
});
test('overlapping resume calls share one purchase object; a third resume never pays again', async () => {
  const store = createMemoryStore(), wallet = createOfflineWallet(), seller = createFixtureSeller();
  await assert.rejects(createBuyer({wallet, store, seller}).buy(C, async step => step === 1), /second_approval_declined/);
  const [{purchaseId}] = await store.listPurchases();
  const fresh = createBuyer({wallet, store, seller});
  const [a, b] = await Promise.allSettled([fresh.resume(purchaseId, yes), fresh.resume(purchaseId, yes)]);
  assert.deepEqual([a.status, b.status].sort(), ['fulfilled', 'rejected']);
  assert.match((a.status === 'rejected' ? a : b).reason.message, /purchase_busy/);
  assert.equal((await fresh.status(purchaseId)).status, 'simulated_complete', 'status agrees with the store');
  assert.equal((await fresh.resume(purchaseId, yes)).status, 'simulated_complete');
  assert.equal(payCalls(wallet), 1);
});
test('a Start that ran is never saved as refused when a later save fails', async () => {
  const store = failingStore(['agreement_anchored']), wallet = createOfflineWallet(), seller = createFixtureSeller();
  await assert.rejects(createBuyer({wallet, store, seller}).buy(C, yes), /synthetic_store_failure/);
  const [{purchaseId, record}] = await store.listPurchases();
  assert.equal(record.status, 'start_outcome_unknown');
  await assert.rejects(createBuyer({wallet, store, seller}).resume(purchaseId, yes), /start_outcome_unknown_reconcile/);
  assert.equal(startCalls(wallet), 1); assert.equal(payCalls(wallet), 0);
});
test('a refusal from the Start seam itself is still recorded as refused', async () => {
  const store = createMemoryStore(), wallet = createOfflineWallet();
  wallet.start = async (...args) => {wallet.calls.push({step: 'start', args}); throw Error('Writes are stopped');};
  await assert.rejects(createBuyer({wallet, store, seller: createFixtureSeller()}).buy(C, yes), /Writes are stopped/);
  const [{record}] = await store.listPurchases();
  assert.equal(record.status, 'refused'); assert.equal(payCalls(wallet), 0);
});
