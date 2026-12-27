// A wallet that fetched the Agreement request and signed nothing with it: its purchase ends once the chain shows another transaction
// with the request's account number and an empty address. Everything else keeps the purchase and its wallet held. Over the enabled app,
// its routes, its database and the installed client.
import { numberUsed } from './helpers/fetched-guidance.mjs';
import { test } from 'node:test';
import { separateConnections, recordCreateSigning } from './fixtures/purchase-record.mjs';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalize } from '@kynesyslabs/dacs';
import { agreementRequestHash } from '@kynesyslabs/dacs-client';
import './helpers/lift-purchase-hold.mjs';

separateConnections();

const { CREATE_JOURNAL_HEADER } = await import('../src/portal/agreement-create-delivery.mjs');
const { releaseWorld } = await import('./helpers/stranded-agreement.mjs');
const { fetchWithBridgeReads } = await import('./helpers/fetched-request-reads.mjs');
const { NETWORK_INFO, TRIES, chainOver, fetchedPurchase, marks, post, signedTransfer, wait } = await import('./helpers/spent-request.mjs');
const { fetched } = await import('./helpers/sign-repeat-matrix.mjs');
const { installedStart } = await import('./helpers/installed-start-world.mjs');
const { createLaneView, walletLane } = await import('../src/portal/agreement-create-lane.mjs');

const HELD = `The purchase already started: a wallet fetched the Agreement request and may have signed it. This wallet stays locked. Do not approve it again. ${numberUsed} this page again.`;
const PROVEN = 'This purchase has ended and nothing was paid. A wallet fetched its request, but it can no longer be recorded: another transaction from that wallet used its account number.';
const REASON = 'a wallet fetched the Agreement request; another transaction of that wallet used its account number, and no Agreement stands at its address';
const PROOF_READS = ['getTransactionHistory', 'getTxByHash', 'getNetworkInfo', 'getTransactionStatus', 'getStorageProof'];

async function world(t, options) {
  const w = await releaseWorld(t, { settings: { intentApproval: 'on' }, ...options }), chain = chainOver(w), { ops } = w.h.app.services;
  return { w, chain, statusOf: ({ operationId }) => w.h.app.db.prepare('SELECT status FROM operations WHERE id = ?').get(operationId).status,
    ends: ({ operationId }) => ops.history(operationId).filter(({ data }) => data?.reason === REASON).length };
}
const markOf = ({ planned, address }, { hash }, { blockNumber = 15, height = 20 } = {}) => ({ state: 'retired', hash: null, proofs: { lane: { browserStages: 0 },
  nonce: { planned, transaction: { hash, blockNumber } }, absence: { storageAddress: address, blockNumber: height } } });
const again = TRIES['a check'];
const deliveryOf = w => w.h.app.services.switchOn.delivery;

test('a fetched request that nobody signed is held until the wallet uses its account number, and then its purchase ends once', async t => {
  const { w, chain, statusOf, ends } = await world(t);
  for (const [name, comesBack] of Object.entries(TRIES)) await t.test(name, async () => {
    const buyer = await w.linkBuyer(), purchase = await fetchedPurchase(w, buyer);
    wait(w);
    const held = await comesBack(w, buyer, purchase);
    assert.equal(held.http, 200);
    if (name === 'a No') assert.deepEqual(held.ended, { state: 'already-started', text: HELD });
    if (name === 'the next purchase') assert.equal(held.refused, 'unpaid_purchase_account_limit');
    assert.deepEqual([statusOf(purchase), marks(w, purchase), w.delivered(purchase).state], ['agreement_pending', [], 'claimed']);

    const used = chain.include(signedTransfer(buyer.user.wallet, purchase.planned));
    wait(w);
    const freed = await comesBack(w, buyer, purchase);
    assert.equal(freed.http, 200);
    if (name === 'a No') assert.deepEqual([freed.ended.state, freed.ended.text.startsWith(PROVEN)], ['ended', true]);
    if (name === 'the next purchase') assert.equal(freed.refused, undefined);
    else assert.equal(freed.status, 'cancelled');
    assert.deepEqual([statusOf(purchase), ends(purchase), marks(w, purchase).at(-1)], ['cancelled', 1, markOf(purchase, used)]);

    // Asked again in every way, nothing more is read about it or saved for it.
    const saved = marks(w, purchase);
    chain.reads.length = 0;
    wait(w);
    const repeated = [await TRIES['a No'](w, buyer, purchase), await again(w, buyer, purchase), await TRIES['the next purchase'](w, buyer)];
    assert.deepEqual(repeated.map(answer => answer.ended?.state ?? answer.error ?? answer.refused), ['ended', 'invalid_state', undefined]);
    assert.deepEqual([chain.reads, marks(w, purchase), statusOf(purchase), ends(purchase)], [[], saved, 'cancelled', 1]);
  });
});

test('a lost claim answer, a save that failed in the browser and a No right after the fetch each end the same way', async t => {
  const { w, chain, statusOf } = await world(t);
  const cases = {
    // The wallet asks for its request a second time and gets no bytes.
    'the answer of the claim was lost': async (_buyer, purchase) => assert.deepEqual((await post(w, purchase, 'agreement-create/challenge', { start: purchase.start.id })).delivery.state, 'claimed'),
    'the save in the browser failed': async (_buyer, purchase) => assert.equal((await w.journal()).some(([key, value]) => key.startsWith('sr2/wallet/') && value?.approved?.logicalAddress === purchase.request.logicalAddress), false),
    'the buyer said No right after the fetch': async (_buyer, purchase) => assert.equal((await post(w, purchase, 'decline', { page: 'agreement' })).ended.text, HELD),
  };
  for (const [name, happens] of Object.entries(cases)) await t.test(name, async () => {
    const buyer = await w.linkBuyer(), purchase = await fetchedPurchase(w, buyer);
    await happens(buyer, purchase);
    wait(w);
    assert.equal((await again(w, buyer, purchase)).status, 'agreement_pending');
    chain.include(signedTransfer(buyer.user.wallet, purchase.planned));
    wait(w);
    assert.equal((await again(w, buyer, purchase)).status, 'cancelled');
    assert.equal(statusOf(purchase), 'cancelled');
  });
});

test('a purchase whose time is over ends as expired on the same proof', async t => {
  const { w, chain, statusOf, ends } = await world(t);
  for (const saved of [false, true]) await t.test(saved ? 'its expiry was saved before' : 'nobody saved its expiry yet', async () => {
    const buyer = await w.linkBuyer(), purchase = await fetchedPurchase(w, buyer);
    w.clock.at = purchase.expiresAt + 1000;
    if (saved) w.end(buyer, purchase, 'expired');
    chain.include(signedTransfer(buyer.user.wallet, purchase.planned));
    await (saved ? again(w, buyer, purchase) : w.nextPrepare(buyer));
    assert.deepEqual([statusOf(purchase), ends(purchase), marks(w, purchase).at(-1).state], ['expired', saved ? 0 : 1, 'retired']);
    w.clock.at = null;
  });
});

test('an answer of the node that does not prove both parts keeps the purchase held, and nothing is saved', async t => {
  const { w, chain, statusOf } = await world(t), buyer = await w.linkBuyer(), other = await w.linkBuyer(), purchase = await fetchedPurchase(w, buyer);
  const { wallet } = buyer.user, stranger = other.user.wallet, { planned, address, request } = purchase, { content: requested } = request.transaction;
  const spent = (change = {}, options = {}) => () => { chain.include(signedTransfer(wallet, planned, options)); chain.answers = change; };
  const inBody = change => spent({ getTxByHash: tx => ({ ...tx, content: { ...tx.content, ...change } }) }), proof = change => spent({ getStorageProof: answer => ({ ...answer, ...change }) });
  const oneProof = change => spent({ getStorageProof: answer => ({ ...answer, proofs: [{ ...answer.proofs[0], ...change }] }) });
  const refuse = () => { throw new Error('TEST the node read fails'); };
  const cases = {
    'nothing used the number': () => {},
    'only a higher number was used': () => chain.include(signedTransfer(wallet, planned + 1)),
    'another account paid for the transaction': spent({}, { content: { from_ed25519_address: stranger.address } }),
    'another key signed the transaction': spent({}, { signer: stranger }),
    'the transaction was read with another paying key': inBody({ from_ed25519_address: stranger.address }),
    'the transaction was read from another account': inBody({ from: stranger.address }),
    'the transaction was read with another number': inBody({ nonce: planned + 1 }),
    'the transaction stands at the address of the request': spent({}, { content: { to: address } }),
    'the transaction carries the request': spent({}, { content: { data: requested.data } }),
    'the transaction was read under another hash': spent({ getTxByHash: tx => ({ ...tx, hash: 'c'.repeat(64) }) }),
    'the transaction is not confirmed': spent({ getTxByHash: tx => ({ ...tx, status: 'pending' }) }),
    'the transaction has no block': spent({ getTxByHash: tx => ({ ...tx, blockNumber: undefined }) }),
    'the transaction is gone': spent({ getTxByHash: () => null }),
    'the signature is of another kind': spent({ getTxByHash: tx => ({ ...tx, signature: { ...tx.signature, type: 'falcon' } }) }),
    'the result of its block is not recorded yet': spent({ getTransactionStatus: answer => ({ ...answer, checkedThroughBlock: 15, resultCommittedInBlock: null }) }),
    'its status names another block': spent({ getTransactionStatus: answer => ({ ...answer, blockNumber: 14 }) }),
    'its status and its body name two blocks, each whole by itself': spent({ getTransactionStatus: answer => ({ ...answer, blockNumber: 14, resultCommittedInBlock: 15 }) }),
    'its status does not say in which block the result was committed': spent({ getTransactionStatus: ({ state, blockNumber, checkedThroughBlock }) => ({ state, blockNumber, checkedThroughBlock }) }),
    'its status says only that it is included': spent({ getTransactionStatus: ({ state, blockNumber }) => ({ state, blockNumber }) }),
    // Its status and its body are two reads; the node takes the failure in once it has answered the first of them.
    'the transaction fails between the two reads': () => {
      spent()();
      const [row] = chain.rows, fails = answer => { row.status = 'failed'; return answer; };
      chain.answers = { getTransactionStatus: fails, getTxByHash: fails };
    },
    'the history has a row that cannot be read': () => { spent()(); chain.rows.unshift({ status: 'confirmed', hash: 'd'.repeat(64), content: { from: wallet.address } }); },
    'the address was read before that block': proof({ asOfBlock: 14 }),
    'the address was read without a block': proof({ asOfBlock: undefined }),
    'the block of the address read is text': proof({ asOfBlock: '20' }),
    'the address read is empty': proof({ proofs: [] }),
    'the address read names another address': oneProof({ storageAddress: 'stor-' + '0'.repeat(40) }),
    'the address read does not say what stands there': oneProof({ record: undefined }),
    'something stands at the address': () => { spent()(); chain.records[address] = { owner: wallet.address }; },
    ...Object.fromEntries(PROOF_READS.map(message => [`${message} fails`, spent({ [message]: refuse })])),
  };
  const before = await w.saved();
  for (const [name, set] of Object.entries(cases)) await t.test(name, async () => {
    Object.assign(chain, { rows: [], records: {}, answers: {} });
    set();
    wait(w);
    chain.reads.length = 0;
    const answer = await again(w, buyer, purchase);
    assert.deepEqual([answer.http, answer.status, chain.reads.length > 0], [200, 'agreement_pending', true]);
    assert.equal(await w.saved(), before);
  });
  Object.assign(chain, { rows: [], records: {}, answers: {} });
  chain.include(signedTransfer(wallet, planned), 20);
  wait(w);
  assert.equal((await again(w, buyer, purchase)).status, 'cancelled', 'the block of the address read may be the block of the transaction');
  assert.equal(statusOf(purchase), 'cancelled');
});

test('a sign of a signature in the records of the server keeps the purchase held on the same chain, and nothing is saved', async t => {
  const { w, chain, statusOf } = await world(t), { db } = w.h.app;
  const stage = 'dispatch-started', hash = 'e'.repeat(64), event = (kind, body) => (_buyer, purchase) => deliveryOf(w).appendEvent({ deliveryId: w.delivered(purchase).delivery_id, kind, body });
  const lane = lease => (_buyer, { operationId }) => recordCreateSigning(db, operationId, lease);
  const cases = {
    'a lease was given': lane('a'.repeat(64)),
    'a lease can still be given': lane(null),
    'a browser stage is stored': event('browser-stage', { stage, passId: 'TEST', hash }),
    'a result is stored': event('result', { state: 'submitted', hash }),
    'a retirement named a signature': event('retirement', { state: 'pending', hash, lane: 'TEST', nonce: 1, historyDigest: hash }),
    'the wallet journal holds a signed copy': async (buyer, { request }) => createLaneView({ journal: w.h.app.services.clientJournal }).put(
      walletLane({ network: request.network, chainIdentity: request.transaction.content.chainIdentity, address: buyer.wallet }), { stage: 'signed', signedTransaction: request.transaction, hash }),
  };
  for (const [name, set] of Object.entries(cases)) await t.test(name, async () => {
    const buyer = await w.linkBuyer(), purchase = await fetchedPurchase(w, buyer);
    await set(buyer, purchase);
    chain.include(signedTransfer(buyer.user.wallet, purchase.planned));
    const before = await w.saved();
    chain.reads.length = 0;
    for (const why of ['a No', 'a check']) {
      wait(w);
      await TRIES[why](w, buyer, purchase);
      assert.equal(await w.saved(), before);
    }
    // The wallet journal is read beside the chain; everything else is known before a read.
    assert.equal(chain.reads.length > 0, name === 'the wallet journal holds a signed copy');
    assert.equal(statusOf(purchase), 'agreement_pending');
  });
  await t.test('a lane that can get no lease any more does not hold it', async () => {
    const buyer = await w.linkBuyer(), purchase = await fetchedPurchase(w, buyer);
    lane(null)(buyer, purchase);
    chain.include(signedTransfer(buyer.user.wallet, purchase.planned));
    assert.equal((await post(w, purchase, 'withdraw-approval')).withdrawn, true);
    wait(w);
    assert.equal((await again(w, buyer, purchase)).status, 'cancelled');
  });
  await t.test('a purchase on hold after a restart is not tried', async () => {
    const buyer = await w.linkBuyer(), purchase = await fetchedPurchase(w, buyer);
    chain.include(signedTransfer(buyer.user.wallet, purchase.planned));
    await w.restart();
    wait(w);
    chain.reads.length = 0;
    for (const more of [TRIES['a No'], again]) await more(w, buyer, purchase);
    assert.deepEqual([chain.reads, statusOf(purchase), marks(w, purchase)], [[], 'agreement_pending', []]);
  });
});

test('a mark that does not name its whole proof counts as held, and a whole proof can still end the purchase', async t => {
  const { w, chain, statusOf } = await world(t);
  const cases = { 'a mark of an account number alone': ({ planned }) => ({ lane: { browserStages: 0 }, absence: null, nonce: { planned, observed: planned + 1 } }) };
  const without = change => purchase => { const { proofs } = markOf(purchase, { hash: 'f'.repeat(64) }); change(proofs); return proofs; };
  cases['no hash'] = without(proofs => { delete proofs.nonce.transaction.hash; });
  cases['no block of the transaction'] = without(proofs => { delete proofs.nonce.transaction.blockNumber; });
  cases['no block of the address read'] = without(proofs => { delete proofs.absence.blockNumber; });
  cases['an address read before the transaction'] = without(proofs => { proofs.absence.blockNumber = 14; });
  cases['another address'] = without(proofs => { proofs.absence.storageAddress = 'stor-' + '0'.repeat(40); });
  for (const [name, proofsOf] of Object.entries(cases)) await t.test(name, async () => {
    const buyer = await w.linkBuyer(), purchase = await fetchedPurchase(w, buyer), { operationId } = purchase;
    deliveryOf(w).appendEvent({ deliveryId: w.delivered(purchase).delivery_id, kind: 'retirement', body: { state: 'retired', hash: null, proofs: proofsOf(purchase) } });
    assert.equal(deliveryOf(w).forOperation(operationId).retirement, 'pending-retirement');
    assert.deepEqual(deliveryOf(w).effectAuthority(operationId), { ok: false, reason: 'evidence_conflict' });
    wait(w);
    assert.deepEqual([(await TRIES['a No'](w, buyer, purchase)).ended.state, statusOf(purchase), marks(w, purchase).length], ['already-started', 'agreement_pending', 1]);
    const used = chain.include(signedTransfer(buyer.user.wallet, purchase.planned));
    wait(w);
    await again(w, buyer, purchase);
    assert.deepEqual([statusOf(purchase), marks(w, purchase).at(-1), deliveryOf(w).forOperation(operationId).retirement], ['cancelled', markOf(purchase, used), 'retired']);
  });
});

test('one try of a purchase runs at a time, and the next one waits longer after each', async t => {
  const { w, chain } = await world(t), buyer = await w.linkBuyer(), purchase = await fetchWithBridgeReads(w, buyer, chain), { switchOn } = w.h.app.services;
  const tried = () => switchOn.endPurchase({ accountId: buyer.accountId, operationId: purchase.operationId, why: 'agreement' });
  w.clock.at = Date.now();
  let open;
  const reads = new Promise(started => { chain.before.getTransactionHistory = () => new Promise(resolve => { open = resolve; started(); }); });
  const both = Promise.all([tried(), tried()]);
  await Promise.race([reads, both]);
  delete chain.before.getTransactionHistory;
  assert.ok(open, 'a try reads the transactions of the wallet');
  open();
  for (const { ended } of await both) assert.equal(ended.state, 'already-started');
  assert.deepEqual(chain.reads, ['getTransactionHistory']);
  // 2, 4, 8, 16 and 32 seconds, then one minute.
  for (const seconds of [2, 4, 8, 16, 32, 60, 60]) {
    chain.reads.length = 0;
    wait(w, seconds * 1000 - 1);
    await tried();
    assert.equal(chain.reads.length, 0, `nothing is read before ${seconds} seconds`);
    wait(w, 1);
    await tried();
    assert.deepEqual(chain.reads, ['getTransactionHistory'], `one try after ${seconds} seconds`);
  }
});

test('while the stop file is there nothing is read or saved, also when it comes during the reads', async t => {
  const { w, chain, statusOf } = await world(t), buyer = await w.linkBuyer(), purchase = await fetchWithBridgeReads(w, buyer, chain), kill = join(w.h.config.dataDir, 'KILL');
  chain.include(signedTransfer(buyer.user.wallet, purchase.planned));
  writeFileSync(kill, '');
  const { switchOn } = w.h.app.services, before = await w.saved();
  await switchOn.endPurchase({ accountId: buyer.accountId, operationId: purchase.operationId, why: 'agreement' });
  assert.deepEqual([chain.reads, await w.saved()], [[], before]);
  rmSync(kill);
  for (const message of PROOF_READS) {
    chain.before[message] = () => writeFileSync(kill, '');
    wait(w);
    await switchOn.endPurchase({ accountId: buyer.accountId, operationId: purchase.operationId, why: 'agreement' });
    delete chain.before[message];
    rmSync(kill);
    assert.equal(await w.saved(), before, message);
  }
  wait(w);
  await again(w, buyer, purchase);
  assert.equal(statusOf(purchase), 'cancelled');
});

test('a request for another network or another chain is not ended by what this node shows', async t => {
  const { w, chain, statusOf } = await world(t);
  const save = ({ operationId }, request) => assert.equal(w.h.app.db.prepare('UPDATE agreement_create_deliveries SET request_bytes = ?, request_hash = ? WHERE operation_id = ?')
    .run(Buffer.from(canonicalize(request)), agreementRequestHash(request), operationId).changes, 1);
  const others = { 'another network': request => { request.network = 'TEST-network'; }, 'another chain identity': request => { request.transaction.content.chainIdentity = 'ab'.repeat(32); } };
  for (const [name, change] of Object.entries(others)) await t.test(name, async () => {
    const buyer = await w.linkBuyer(), purchase = await fetchedPurchase(w, buyer), other = structuredClone(purchase.request);
    change(other);
    save(purchase, other);
    chain.include(signedTransfer(buyer.user.wallet, purchase.planned));
    const before = await w.saved();
    for (const why of ['a No', 'a check']) {
      wait(w);
      chain.reads.length = 0;
      await TRIES[why](w, buyer, purchase);
      assert.deepEqual([statusOf(purchase), chain.reads], ['agreement_pending', []], why);
      assert.equal(await w.saved(), before, why);
    }
    save(purchase, purchase.request);
    wait(w);
    assert.equal((await again(w, buyer, purchase)).status, 'cancelled', 'the same chain ends the request that is its own');
  });
});

test('what comes between the reads and the save keeps the purchase held', async t => {
  const { w, chain, statusOf, ends } = await world(t), { db, services: { clientJournal: journal } } = w.h.app, kill = join(w.h.config.dataDir, 'KILL');
  const retire = async (_w, _buyer, { operationId, token, claim }) => {
    const answer = await fetch(`${w.h.origin}/portal/api/purchase/${operationId}/agreement-create/retire`, { method: 'POST', headers: { 'content-type': 'application/json', [CREATE_JOURNAL_HEADER]: claim.journalCapability },
      body: canonicalize({ token, hash: null, history: [] }) });
    return { http: answer.status, ...await answer.json() };
  };
  const stop = () => writeFileSync(kill, ''), nothing = () => {};
  const agreement = ({ operationId }) => db.prepare("UPDATE operations SET state = json_set(state, '$.protocol.agreement', json('{\"hash\":\"TEST\"}')) WHERE id = ?").run(operationId);
  const payment = ({ operationId }) => db.prepare(`INSERT INTO signed_relay_grants (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, expires_at, lane_stage, first_signed_phase, signed_at)
    SELECT 'TEST-' || id, id, account_id, json_extract(terms, '$.buyer.wallet'), 'pay', ?, 'handoff', ?, 'signed', 'bind', ? FROM operations WHERE id = ?`).run('c'.repeat(64), Date.now() + 600_000, Date.now(), operationId);
  // The save waits for the lock of the wallet's results, after the last read of the chain.
  const take = journal.withWalletLock.bind(journal);
  let comes = nothing, taken = 0;
  t.mock.method(journal, 'withWalletLock', (key, work, ...more) => take(key, async () => { if (key.startsWith('purchase-evidence/')) { taken += 1; await comes(); } return work(); }, ...more));
  for (const [way, go] of Object.entries({ 'a No on the page': TRIES['a No'], 'the retire route': retire })) {
    for (const [name, happens] of Object.entries({ 'a stop': stop, 'an Agreement of the purchase': agreement, 'a signed payment': payment, 'nothing': nothing })) await t.test(`${way}: ${name}`, async () => {
      const buyer = await w.linkBuyer(), purchase = await fetchedPurchase(w, buyer);
      chain.include(signedTransfer(buyer.user.wallet, purchase.planned));
      wait(w);
      chain.reads.length = 0;
      taken = 0;
      comes = () => { happens(purchase); };
      let answer;
      try { answer = await go(w, buyer, purchase); } finally { comes = nothing; rmSync(kill, { force: true }); }
      assert.deepEqual([chain.reads.at(-1), taken], ['getStorageProof', 1], JSON.stringify(answer));
      const isOver = name === 'nothing';
      assert.deepEqual([statusOf(purchase), ends(purchase), marks(w, purchase).some(({ state }) => state === 'retired')], isOver ? ['cancelled', 1, true] : ['agreement_pending', 0, false]);
      if (go === retire) assert.deepEqual(answer.retirement, { state: isOver ? 'retired' : 'pending-retirement' });
      // A stop saves nothing at all on the page's way; with it gone, the next check ends the purchase.
      if (name !== 'a stop') return;
      if (go !== retire) assert.deepEqual(marks(w, purchase), []);
      wait(w);
      await again(w, buyer, purchase);
      assert.deepEqual([statusOf(purchase), ends(purchase)], ['cancelled', 1]);
    });
  }
});

test('two servers end one purchase once, and a server that dies between the proof and the end or right after it changes nothing about that', async t => {
  const { w, chain, statusOf, ends } = await world(t);
  // What the other server answers to one message. When it ends instead, that is the answer, so no wait outlasts it.
  function start() {
    const child = fork(new URL('./helpers/retire-child.mjs', import.meta.url), [w.h.config.databasePath]), exit = once(child, 'exit');
    const signal = t.signal;
    return { ask: message => { const answer = once(child, 'message', { signal }).then(([value]) => value); child.send(message); return Promise.race([answer, exit]); },
      end: () => { if (child.connected) child.disconnect(); return exit; } };
  }
  async function spentPurchase() {
    const buyer = await w.linkBuyer(), purchase = await fetchedPurchase(w, buyer), used = { ...chain.include(signedTransfer(buyer.user.wallet, purchase.planned)), blockNumber: 15, status: 'confirmed' };
    const { network, transaction: { content: { chainIdentity } } } = purchase.request;
    const reads = { pins: { network, chainIdentity }, found: { status: 'found', hash: used.hash }, getTxByHash: used, getTransactionStatus: { state: 'included', blockNumber: 15, checkedThroughBlock: 20, resultCommittedInBlock: 16 },
      getNetworkInfo: NETWORK_INFO, getStorageProof: { asOfBlock: 20, proofs: [{ storageAddress: purchase.address, record: null }] } };
    return { buyer, purchase, used, reads };
  }
  const here = (buyer, { operationId }) => w.h.app.services.switchOn.endPurchase({ accountId: buyer.accountId, operationId, why: 'agreement' });
  const oneEnd = (purchase, used) => assert.deepEqual([statusOf(purchase), ends(purchase), marks(w, purchase).filter(({ state }) => state === 'retired')], ['cancelled', 1, [markOf(purchase, used)]]);
  const child = start();
  try {
    for (const lead of [-20, 0, 0, 20]) await t.test(`the other server ${lead < 0 ? 'goes first' : lead ? 'goes last' : 'tries at the same moment'}`, async () => {
      const { buyer, purchase, used, reads } = await spentPurchase(), at = performance.timeOrigin + performance.now() + 40;
      wait(w);
      const answer = child.ask({ operationId: purchase.operationId, reads, at });
      while (performance.timeOrigin + performance.now() < at - lead) await new Promise(resolve => setImmediate(resolve));
      const { ended } = await here(buyer, purchase), there = await answer;
      assert.deepEqual([ended.state, there], ['ended', { ended: true }]);
      oneEnd(purchase, used);
    });
  } finally { await child.end(); }
  for (const dies of ['inside', 'after']) await t.test(dies === 'inside' ? 'the server dies before the end is saved' : 'the server dies right after the end is saved', async () => {
    const { buyer, purchase, used, reads } = await spentPurchase(), dying = start();
    const answer = await dying.ask({ operationId: purchase.operationId, reads, at: 0, dies });
    await dying.end();
    assert.deepEqual(answer, [null, 'SIGKILL']);
    if (dies === 'inside') assert.deepEqual([statusOf(purchase), marks(w, purchase)], ['agreement_pending', []]);
    else oneEnd(purchase, used);
    wait(w);
    const next = await TRIES['a No'](w, buyer, purchase);
    assert.deepEqual([next.http, next.status, next.ended.state, next.ended.text.startsWith(PROVEN)], [200, 'cancelled', 'ended', true]);
    oneEnd(purchase, used);
  });
});

// The installed Start router mounts signedAdmission, so the claim already records its CREATE grant.
async function fetchedWithGrant(w) {
  const claim = await fetched(w);
  const { capabilityHash } = w.opened.world.relayAccess.admit({ presented: claim.relayAccess.capability, wallet: w.buyer.address, phase: 'bind' });
  assert.equal(w.db.prepare("SELECT capability_hash FROM signed_relay_grants WHERE operation_id = ? AND kind = 'create'").get(w.purchase.id)?.capability_hash, capabilityHash);
  return claim;
}

test('a retirement without any one part of the proof stays pending and leaves the purchase open', async t => {
  const w = await installedStart(t), claim = await fetchedWithGrant(w), { content } = JSON.parse(Buffer.from(claim.request, 'base64')).transaction;
  const whole = { nonce: { planned: content.nonce, transaction: { hash: 'a'.repeat(64), blockNumber: 3 } }, absence: { storageAddress: content.to, blockNumber: 4 } };
  const parts = {
    'no proof': () => null,
    'a higher number alone': proof => ({ planned: content.nonce, observed: content.nonce + 1, nonce: { planned: proof.nonce.planned, observed: content.nonce + 1 } }),
    'no transaction': proof => { delete proof.nonce.transaction; },
    'no hash': proof => { delete proof.nonce.transaction.hash; },
    'no block of the transaction': proof => { delete proof.nonce.transaction.blockNumber; },
    'another number': proof => { proof.nonce.planned += 1; },
    'no address read': proof => { delete proof.absence; },
    'no block of the address read': proof => { delete proof.absence.blockNumber; },
    'an address read before the transaction': proof => { proof.absence.blockNumber = 2; },
    'another address': proof => { proof.absence.storageAddress = 'stor-' + '0'.repeat(40); },
  };
  const retire = proof => w.delivery.retire({ operationId: w.purchase.id, hash: null, history: [], lane: 'TEST', proof });
  for (const [name, change] of Object.entries(parts)) {
    const proof = structuredClone(whole), changed = change(proof);
    assert.deepEqual([retire(changed === undefined ? proof : changed), w.purchase.status()], [{ state: 'pending-retirement' }, 'agreement_pending'], name);
    assert.equal(w.purchase.history('cancelled').length, 0, name);
  }
  assert.deepEqual([retire(whole), w.purchase.status()], [{ state: 'retired' }, 'cancelled']);
  assert.deepEqual([retire(whole), w.purchase.history('cancelled').length, w.sent()], [{ state: 'retired' }, 1, [0, 0]]);
  assert.deepEqual([w.agreementPrompts, w.agreements.length], [1, 1]);
});

test('a record of the request that lands after the end leads to no payment', async t => {
  const w = await installedStart(t), claim = await fetchedWithGrant(w), { id } = w.purchase, { content } = JSON.parse(Buffer.from(claim.request, 'base64')).transaction;
  const proof = { nonce: { planned: content.nonce, transaction: { hash: 'a'.repeat(64), blockNumber: 1 } }, absence: { storageAddress: content.to, blockNumber: 2 } };
  assert.deepEqual(w.delivery.retire({ operationId: id, hash: null, history: [], lane: 'TEST', proof }), { state: 'retired' });
  await w.sendCreate(claim.request);
  assert.equal(w.node.nonceOf(w.buyer.address), content.nonce);
  assert.equal((await w.recheck()).status, 'cancelled');
  for (const [route, body] of [['challenge', { address: w.buyer.address }], ['approve', { challengeId: 'TEST', signature: '00'.repeat(64) }], ['handoff', {}]]) {
    const refused = await w.post(route, body);
    assert.ok(refused.http >= 400 && !refused.payload, `${route}: ${JSON.stringify(refused)}`);
  }
  assert.deepEqual([w.purchase.status(), w.purchase.history('payment_handoff').length], ['cancelled', 0]);
  assert.equal((await w.recheck()).status, 'cancelled');
  assert.deepEqual([w.purchase.history('cancelled').length, w.agreementPrompts, w.agreements.length, w.sent()], [1, 1, 1, [1, 1]]);
});
