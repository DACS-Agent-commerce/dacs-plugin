import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate} from 'node:timers/promises';
import {createHash, randomUUID} from 'node:crypto';
import {contentHash} from '@kynesyslabs/dacs/canonical';
import {createBuyer, fixtureVerifiedListing, KEYSTORE_MODE, SIMULATED_BUYER_CLAIM} from '../../src/engine.mjs';
import {createFixtureSeller} from '../helpers/fixture-seller.mjs';
import {createOfflineWallet} from '../helpers/simulated-wallet.mjs';
import {createPurchaseJournal, createPurchaseStore, validateJournal} from './fixtures/journal-v2/journal.mjs';
import {createKeystoreWalletActions} from '../../src/wallet.mjs';
import {EXPIRED} from '../../src/page.mjs';
import {recordWalletCalls} from './fixtures/recording-wallet.mjs';

const coords = {listingId: 'fixture-report', version: 1, seller: 'fixture-seller'};
const request = 'fixed-text (no service input)', feeCeiling = '0.3', EVIDENCE_MODE = 'simulated-fixture';
const stages = ['awaiting_first_approval', 'start_outcome_unknown', 'agreement_anchored', 'paying', 'wallet_outcome_unknown', 'simulated_complete'];
const recordKeys = 'purchaseId status coords terms request feeCeiling termsHash startHash expiresAt evidenceMode verification railResolution jobId intent anchor startReceipt receipt createdAt updatedAt';
const viewKeys = 'purchaseId status coords terms request feeCeiling termsHash startHash expiresAt evidenceMode verification railResolution jobId intent anchor capRemaining actualFeeOs actualSpendOs receipt';
const yes = async () => true;
const keys = (value, names) => assert.deepEqual(Object.keys(value).sort(), names.split(' ').sort());
const saved = h => h.snapshots.map(doc => doc.purchases[h.id].status);
const directory = t => {
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'buyer-writes-')));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
};

async function setup(t, nonce = 7) {
  const root = directory(t), stateDir = join(root, 'engine'), keystorePath = join(root, 'ks');
  fs.mkdirSync(stateDir);
  fs.writeFileSync(keystorePath, JSON.stringify({address: '0x' + 'b'.repeat(64)}), {mode: 0o600});
  const h = {stateDir, keystorePath, file: keystorePath + '.purchases.json', time: 1_750_000_000_000,
    approvals: [], attempts: [], addresses: [], snapshots: [], inner: createOfflineWallet()};
  const now = () => h.time;
  const seller = createFixtureSeller(undefined, {now});
  h.offer = await seller.quote(coords.listingId);
  h.verified = fixtureVerifiedListing(h.offer);
  const listing = {get: async () => {
    if (h.expireDuringRead) h.time = h.offer.expiresAt;
    return structuredClone(h.verified);
  }};
  const chain = {storageRead: async () => ({data: h.verified.listing}),
    async addressInfo(address) { h.addresses.push(address); return {nonce}; }};
  const recording = recordWalletCalls({mode: EVIDENCE_MODE, calls: h.inner.calls,
    start: (...args) => h.inner.start(...args), purchase: (...args) => h.inner.purchase(...args),
    checkBudget: (...args) => h.budget?.(...args)});
  h.calls = recording.calls;
  h.approve = async (step, view) => {
    h.approvals.push({step, view, calls: h.calls.length});
    return step !== h.decline;
  };
  let dirFd;
  const fsImpl = {...fs, openSync(path, ...args) {
    const fd = fs.openSync(path, ...args);
    if (path === root) dirFd = fd;
    return fd;
  }, fsyncSync(fd) {
    if (h.failSync && fd === dirFd) { h.failSync = false; throw Error('directory sync failed'); }
    fs.fsyncSync(fd);
  }, closeSync(fd) { if (fd === dirFd) dirFd = undefined; fs.closeSync(fd); }};
  h.reopen = async () => {
    const journal = createPurchaseJournal({keystorePath, fsImpl});
    await journal.open();
    const store = createPurchaseStore(journal);
    const buyer = createBuyer({listing, chain, now, wallet: recording.wallet, stateDir, store: {...store,
      async savePurchase(id, row) {
        h.id = id;
        h.attempts.push(row.status);
        await h.beforeSave?.(row);
        const revision = await store.savePurchase(id, row);
        const doc = await journal.read();
        assert.equal(validateJournal(doc).revision, revision);
        assert.deepEqual(doc.purchases[id], row);
        h.snapshots.push(doc);
        await h.afterSave?.(row, buyer);
        return revision;
      }}});
    return {buyer, store, journal};
  };
  Object.assign(h, await h.reopen());
  h.buy = () => h.buyer.buy(coords, h.approve);
  return h;
}

function checkTerms(h, terms) {
  keys(terms, 'listingId version contentHash seller payee price network rail deliverableHash expiresAt');
  keys(terms.price, 'kind amount currency');
  assert.ok(h.offer.title);
  assert.equal(h.verified.listing.offering.title, h.offer.title);
  assert.deepEqual(terms.price, h.offer.price);
  assert.equal(terms.contentHash, contentHash(h.verified.listing));
  assert.deepEqual(terms, h.approvals[0].view.terms);
}

function checkRecord(h, row, stage) {
  keys(row, recordKeys);
  checkTerms(h, row.terms);
  assert.equal(row.status, stages[stage]);
  assert.equal(row.feeCeiling, feeCeiling);
  assert.equal(row.termsHash, contentHash({terms: row.terms, request, feeCeiling}));
  assert.equal(row.startHash, contentHash({intent: row.intent, request, feeCeiling}));
  assert.deepEqual([row.createdAt, row.updatedAt], [h.time, h.time]);
  const write = row.intent.writes[2];
  keys(write.plan, 'planVersion draft agreementHash separator signedBytes requiredSigners planHash');
  assert.match(write.planHash, /^[a-f0-9]{64}$/);
  assert.equal(write.plan.planHash, write.planHash);
  assert.equal(row.anchor?.state ?? null, stage >= 2 ? 'simulated' : null);
  assert.equal(row.startReceipt?.purchaseId ?? null, stage >= 2 ? h.id : null);
  assert.equal(row.receipt?.purchaseId ?? null, stage === 5 ? h.id : null);
}

async function refusedRecords(t, h, row) {
  const copy = join(directory(t), 'copy');
  fs.writeFileSync(copy, '{}');
  const corrupt = () => createPurchaseJournal({keystorePath: copy});
  await corrupt().open();
  const original = fs.readFileSync(h.file);
  const doc = await h.journal.read();
  const bad = async (mutate, path) => {
    const changed = structuredClone(row);
    mutate(changed);
    const problem = error => {
      assert.equal(error.code, path ? 'purchase_journal_field_unknown' : 'purchase_journal_unreadable');
      if (path) assert.ok(error.path.endsWith('.' + path), error.path);
      assert.doesNotMatch(error.message, /unlisted-value/);
      return true;
    };
    await assert.rejects(h.store.savePurchase(h.id, changed), error => {
      assert.equal(error.code, 'purchase_record_refused');
      return problem(error.cause);
    });
    fs.writeFileSync(copy + '.purchases.json', JSON.stringify({...doc, purchases: {[h.id]: changed}}));
    const other = corrupt();
    await assert.rejects(other.open(), problem);
    await assert.rejects(other.read(), problem);
    assert.deepEqual(fs.readFileSync(h.file), original);
    assert.deepEqual(await h.journal.read(), doc);
  };
  await bad(r => { r.terms.title = h.offer.title; }, 'terms.title');
  const objects = (value, prefix = '') => Object.entries(value).flatMap(([key, child]) => {
    if (!child || typeof child !== 'object') return [];
    const path = prefix + key + '.';
    return [...(Array.isArray(child) ? [] : [path]), ...objects(child, path)];
  });
  for (const prefix of ['', ...objects(row)]) {
    await bad(r => {
      const target = prefix ? prefix.slice(0, -1).split('.').reduce((obj, k) => obj[k], r) : r;
      target.privateKey = 'unlisted-value';
    }, prefix + 'privateKey');
  }
  // A section with optional fields of its own is still required.
  for (const path of objects(row).map(prefix => prefix.slice(0, -1).split('.'))) {
    const key = path.pop();
    if (!/^\d+$/.test(key)) await bad(r => { delete path.reduce((obj, k) => obj[k], r)[key]; });
  }
  for (const change of [
    r => r.purchaseId = randomUUID(), r => r.startReceipt.purchaseId = randomUUID(), r => r.receipt.purchaseId = randomUUID(),
    r => r.status = 'planning', r => r.updatedAt = -1, r => r.coords.version = '1', r => r.terms.version = 0,
    r => r.startReceipt.actualFeeOs = '01', r => r.feeCeiling = '1.0', r => r.intent.writes.pop(),
    r => r.intent.writes[2].plan.signedBytes[0] = 256, r => r.intent.writes[3].sizeBytes = 0,
    r => r.intent.writes[2].plan.requiredSigners[1] = r.intent.writes[2].plan.requiredSigners[0],
    r => delete r.intent.writes[2].plan.planHash, r => r.intent.writes[2].planHash = '0',
    r => r.intent.writes[2].plan.planHash = 'A'.repeat(64), r => {
      const plan = r.intent.writes[2].plan;
      plan.planHash = (plan.planHash[0] === 'a' ? 'b' : 'a') + plan.planHash.slice(1);
    }
  ]) await bad(change);
  await bad(r => r.intent.writes.push(r.intent.writes[0]), 'writes.4');
  // A hole exists only in memory; in the file it would read as a fifth write. The save itself must refuse it.
  const holed = structuredClone(row);
  holed.intent.writes.length++;
  await assert.rejects(h.store.savePurchase(h.id, holed), error => {
    assert.equal(error.code, 'purchase_record_refused');
    assert.equal(error.cause.code, 'purchase_journal_unreadable');
    return true;
  });
  assert.deepEqual(fs.readFileSync(h.file), original);
  await bad(r => r.coords.extra = 'unlisted-value', 'coords.extra');
  const bounds = structuredClone(row);
  bounds.request = 'é'.repeat(1024);
  bounds.coords = {listingId: 'a'.repeat(256)};
  bounds.railResolution = {disposition: 'verified', reason: 'fixture', authorityBasis: 'pa2'};
  bounds.intent.writes[0].bytes = 'ab'.repeat(32768);
  bounds.intent.writes[2].plan.signedBytes = Array(32768).fill(255);
  bounds.intent.writes[2].plan.draft.terms.deliverable.schemaUrl = 'urn:fixture';
  bounds.startReceipt.reservedMaximumOs = '1'.repeat(39);
  bounds.feeCeiling = '1'.repeat(24);
  bounds.updatedAt = Number.MAX_SAFE_INTEGER;
  for (const change of [
    r => r.request = bounds.request + 'a', r => r.coords = {listingId: bounds.coords.listingId + 'a'},
    r => r.intent.writes[0].bytes = bounds.intent.writes[0].bytes + 'ab',
    r => r.intent.writes[2].plan.signedBytes = Array(32769).fill(0),
    r => r.startReceipt.reservedMaximumOs = '1'.repeat(40), r => r.feeCeiling = '1'.repeat(25),
    r => r.updatedAt = Number.MAX_SAFE_INTEGER + 1
  ]) await bad(change);
  for (const c of [bounds.coords, {...bounds.coords, version: 1}, {...bounds.coords, seller: 'fixture-seller'}, 'fixture-report']) {
    await h.journal.read();
    bounds.coords = c;
    await h.store.savePurchase(h.id, bounds);
    assert.deepEqual(await (await h.reopen()).store.getPurchase(h.id), bounds);
    const text = fs.readFileSync(h.file, 'utf8');
    assert.equal(Buffer.byteLength(text), text.length + 1024);
  }
  assert.equal(h.calls.length, 2);
}

test('the public engine writes valid Start and Pay journal records through the offline wallet', async t => {
  for (const nonce of [7, 9]) {
    const h = await setup(t, nonce);
    const {start, purchase} = h.inner;
    for (const [name, method, stage] of [['start',start,1], ['purchase',purchase,4]]) {
      h.inner[name] = async (...args) => {
        assert.equal((await h.store.getPurchase(h.id)).status, stages[stage]);
        return method(...args);
      };
    }
    const result = await h.buy();
    assert.deepEqual(h.approvals.map(a => [a.step, a.calls]), [[1,0],[2,1]]);
    for (const {view} of h.approvals) checkTerms(h, view.terms);
    checkTerms(h, result.terms);
    assert.deepEqual(h.calls.map(c => c.method), ['start', 'purchase']);
    assert.deepEqual(h.addresses, ['0x' + SIMULATED_BUYER_CLAIM.slice(-64)]);
    const first = h.snapshots[0].purchases[h.id];
    assert.deepEqual(h.calls[0].args, [first.intent, h.id, {feeCeiling, request, termsHash: first.startHash, expiresAt: first.expiresAt}]);
    assert.equal(h.calls[0].args[0].writes[3].anchorNonce, nonce + 1);
    assert.deepEqual(saved(h), stages);
    for (const [index, doc] of h.snapshots.slice().entries()) {
      assert.deepEqual([doc.revision, doc.entries, doc.active], [index + 1, {}, null]);
      checkRecord(h, doc.purchases[h.id], index);
    }
    const fresh = await h.reopen();
    assert.deepEqual(await fresh.journal.read(), h.snapshots[5]);
    assert.deepEqual(await fresh.buyer.status(h.id), result);
    const row = await fresh.store.getPurchase(h.id);
    checkRecord(h, row, 5);
    if (nonce === 7) await refusedRecords(t, h, row);
  }
});

test('a restart at each saved stage never repeats a wallet step', async t => {
  const h = await setup(t);
  await h.buy();
  for (const [index, doc] of h.snapshots.slice().entries()) {
    fs.writeFileSync(h.file, JSON.stringify(doc));
    const {buyer} = await h.reopen();
    const count = h.calls.length, approved = [];
    const resume = buyer.resume(h.id, async step => { approved.push(step); return true; });
    if ([2,3,5].includes(index)) assert.equal((await resume).status, 'simulated_complete');
    else await assert.rejects(resume, {message: {0:'purchase_not_resumable', 1:'start_outcome_unknown_reconcile', 4:'payment_outcome_unknown_reconcile'}[index]});
    const unpaid = index === 2 || index === 3;
    assert.deepEqual(approved, unpaid ? [2] : []);
    assert.deepEqual(h.calls.slice(count).map(c => c.method), unpaid ? ['purchase'] : []);
  }
});

test('an unknown engine outcome remains held in the journal after restart', async t => {
  for (const [step, stage, message] of [['start',1,'start_outcome_unknown_reconcile'], ['purchase',4,'payment_outcome_unknown_reconcile']]) {
    const h = await setup(t);
    h.inner[step] = async () => { throw Error('interrupted'); };
    await assert.rejects(h.buy(), /interrupted/);
    const fresh = await h.reopen(), before = await fresh.journal.read();
    assert.equal((await fresh.buyer.status(h.id)).status, stages[stage]);
    await assert.rejects(fresh.buyer.resume(h.id, h.approve), {message});
    assert.deepEqual(await fresh.journal.read(), before);
    assert.deepEqual([h.calls.length, h.approvals.length], step === 'start' ? [1,1] : [2,2]);
  }
});

async function paused(operation, reached, release, inspect) {
  try {
    await Promise.race([reached.promise, operation.then(() => assert.fail('completed before pause'))]);
    await inspect();
  } finally {
    release.resolve();
    await operation.catch(() => {});
  }
}

test('the buyer reports completion only after the final purchase save succeeds', async t => {
  for (const fault of ['none', 'before', 'resumed', 'sync']) {
    const h = await setup(t), failure = Error('not committed');
    const reached = Promise.withResolvers(), release = Promise.withResolvers();
    let baseline;
    h.afterSave = async (row, buyer) => {
      if (row.status === stages[4]) baseline = await buyer.status(h.id);
    };
    h.beforeSave = async row => {
      if (row.status !== stages[5]) return;
      assert.equal(row.receipt.actualSpendOs, '0');
      reached.resolve();
      await release.promise;
      if (fault === 'before' || fault === 'resumed') throw failure;
      h.failSync = fault === 'sync';
    };
    if (fault === 'resumed') {
      h.decline = 2;
      await assert.rejects(h.buy(), /second_approval_declined/);
      h.decline = null;
    }
    const operation = fault === 'resumed' ? h.buyer.resume(h.id, h.approve) : h.buy();
    const unknown = async () => {
      keys(baseline, viewKeys);
      assert.deepEqual([baseline.status, baseline.receipt, baseline.actualSpendOs], [stages[4], null, '0']);
      assert.deepEqual(await h.buyer.status(h.id), baseline);
    };
    await paused(operation, reached, release, async () => {
      await unknown();
      assert.deepEqual(await h.journal.read(), h.snapshots.at(-1));
      assert.equal(saved(h).at(-1), stages[4]);
    });
    if (fault === 'none') {
      assert.equal((await operation).status, stages[5]);
      assert.deepEqual(await h.buyer.resume(h.id, h.approve), await operation);
    } else {
      await assert.rejects(operation, fault === 'sync' ? {code: 'purchase_journal_commit_uncertain'} : error => error === failure);
      await unknown();
      await assert.rejects(h.buyer.resume(h.id, h.approve), /payment_outcome_unknown_reconcile/);
    }
    const doc = await h.journal.read();
    const fresh = await h.reopen();
    const completed = fault === 'none' || fault === 'sync';
    assert.equal(doc.revision, completed ? 6 : fault === 'resumed' ? 7 : 5);
    assert.deepEqual(doc, await fresh.journal.read());
    const view = await fresh.buyer.status(h.id);
    assert.equal(view.status, completed ? stages[5] : stages[4]);
    assert.deepEqual(view.receipt, doc.purchases[h.id].receipt);
    if (fault !== 'sync') assert.deepEqual(await h.buyer.status(h.id), view);
    if (completed) assert.deepEqual(await fresh.buyer.resume(h.id, h.approve), view);
    else await assert.rejects(fresh.buyer.resume(h.id, h.approve), /payment_outcome_unknown_reconcile/);
    assert.deepEqual(h.attempts, fault === 'resumed' ? [...stages.slice(0,4), 'pay_refused', ...stages.slice(3)] : stages);
    assert.deepEqual(h.calls.map(c => c.method), ['start', 'purchase']);
    assert.deepEqual(h.approvals.map(a => a.step), fault === 'resumed' ? [1,2,2] : [1,2]);
  }
});

test('the offline engine is tested on an unchanged copy of its version 2 journal', () => {
  const copy = fs.readFileSync(new URL('./fixtures/journal-v2/journal.mjs', import.meta.url));
  assert.equal(createHash('sha256').update(copy).digest('hex'), '08862d3ac83092919361c58b7ef06ea005b24e75e9c8ecd991ff8cb6a3102abe');
});

/**
 * The wallet has a keystore of its own beside the engine's: it reads a version 3 journal and would refuse the engine's. The engine
 * saves nothing in the wallet's store, so every purchase is unknown there.
 */
async function keystore(h, limit = 2_600_000_000n) {
  const stateDir = h.keystorePath + '.state', keystorePath = h.keystorePath + '.seam';
  fs.mkdirSync(stateDir, {recursive: true});
  fs.copyFileSync(h.keystorePath, keystorePath);
  const purchaseStore = {savePurchase: assert.fail, getPurchase: async () => null, listPurchases: assert.fail};
  const wallet = await createKeystoreWalletActions({stateDir, config: {keystorePath, stateDir, network: 'testnet',
    writesEnabled: true, dailyCapOs: limit}, admitTestnet: async () => true, purchaseStore});
  // The offline engine passes no storage reserve and the wallet requires one, so the smallest stands in for it.
  return {...wallet, checkBudget: (terms, fee, _reserve, id) => wallet.checkBudget(terms, fee, 1n, id), exactCheck: wallet.checkBudget};
}

test('a funded engine request is refused before any wallet or journal effect', async t => {
  const h = await setup(t), wallet = await keystore(h);
  const before = await h.journal.read();
  const buyer = createBuyer({wallet});
  await assert.rejects(buyer.buy({}, h.approve), /funded_purchase_unavailable/);
  await assert.rejects(buyer.resume('missing', h.approve), /funded_purchase_unavailable/);
  assert.deepEqual([wallet.calls, h.approvals], [[], []]);
  assert.deepEqual(await h.journal.read(), before);
});

test('each wallet validates listing coordinates before reading and ignores request mode overrides', async () => {
  let reads = 0;
  const listing = {get: async () => { reads++; throw Error('read'); }};
  const seller = 'did:demos:agent:' + 'b'.repeat(64), valid = {...coords, seller};
  const simulation = createBuyer({listing, wallet: createOfflineWallet()});
  for (const changed of [seller.replace('did:', 'DID:'), seller.slice(0,-1) + 'B', seller + '?foo=bar']) {
    await assert.rejects(simulation.quote({...valid, seller: changed}), /invalid_listing_coordinates/);
    await assert.rejects(simulation.buy({...valid, seller: changed}, yes), /invalid_listing_coordinates/);
  }
  const wallet = {...createOfflineWallet(), mode: KEYSTORE_MODE};
  const buyer = createBuyer({wallet, listing});
  const cases = [
    [{listingId: coords.listingId, version: 1}, ['seller:missing']], [{listingId: coords.listingId, seller}, ['version:missing']],
    [{seller, version: 1}, ['listingId:missing']], [{...valid, listingId: '..'}, ['listingId:wrong']],
    [{...valid, version: '1'}, ['version:wrong']], [coords, ['seller:wrong']],
    [{...valid, seller: seller + '?foo=bar'}, ['seller:wrong']], [{...valid, unlisted: 1}, ['extra']],
    [coords.listingId, ['listingId:missing','version:missing','seller:missing']],
    ...['mode', 'walletMode'].map(key => [{...coords, [key]: EVIDENCE_MODE}, ['seller:wrong','extra']])
  ];
  for (const mode of [KEYSTORE_MODE, EVIDENCE_MODE]) {
    wallet.mode = mode;
    for (const [input, fields] of cases) await assert.rejects(buyer.quote(input), error => {
      assert.equal(error.message, 'invalid_listing_coordinates');
      assert.ok(Object.isFrozen(error.fields));
      assert.deepEqual(error.fields, fields);
      return true;
    });
  }
  assert.equal(reads, 0);
  await assert.rejects(buyer.quote(valid), /^Error: read$/);
  assert.equal(reads, 1);
});

function checkView(h, view, status) {
  keys(view, viewKeys);
  checkTerms(h, view.terms);
  assert.equal(view.status, status);
  assert.deepEqual(view.coords, coords);
  assert.deepEqual([view.purchaseId, view.request, view.feeCeiling], [h.id, request, feeCeiling]);
  assert.deepEqual([view.verification, view.evidenceMode, view.railResolution], [EVIDENCE_MODE, EVIDENCE_MODE, null]);
  assert.deepEqual([view.capRemaining, view.actualFeeOs, view.actualSpendOs], ['10','0','0']);
  assert.equal(view.expiresAt, h.offer.expiresAt);
  assert.equal(typeof view.jobId, 'string');
  assert.match(view.startHash, /^[0-9a-f]{64}$/);
  assert.equal(view.termsHash, contentHash({terms: view.terms, request, feeCeiling}));
  assert.equal(view.anchor?.state ?? null, status === stages[0] ? null : 'simulated');
  assert.equal(view.receipt?.purchaseId ?? null, status === stages[5] ? h.id : null);
  const allowed = ['kind','payloadHash','messageHash','agreementHash','separator','createPayloadHash',
    'maxFeeOs','storageFeeOs','logicalAddress','storageAddress','planHash','bundleHash'];
  const {writes, ...rest} = h.snapshots[0].purchases[h.id].intent;
  assert.deepEqual(view.intent, {...rest, writes: writes.map(w => Object.fromEntries(Object.entries(w).filter(([k]) => allowed.includes(k))))});
}

test('the public engine returns the agreed purchase view and members', async t => {
  const promised = value => { assert.ok(value instanceof Promise); return value; };
  for (const decline of [undefined, 2]) {
    const h = await setup(t);
    keys(h.buyer, 'buy list diagnostics quote resume search status');
    h.decline = decline;
    let result;
    if (decline) {
      await assert.rejects(h.buy(), /second_approval_declined/);
      h.decline = null;
      result = await promised((await h.reopen()).buyer.resume(h.id, h.approve));
    } else result = await promised(h.buy());
    checkView(h, result, stages[5]);
    for (const a of h.approvals) checkView(h, a.view, a.step === 1 ? stages[0] : stages[3]);
    const fresh = await h.reopen(), before = await fresh.journal.read();
    const cached = decline ? fresh.buyer : h.buyer;
    for (const buyer of [cached, (await h.reopen()).buyer]) {
      const status = await promised(buyer.status(h.id));
      assert.deepEqual(status, result);
      status.terms.price.amount = '2';
      assert.deepEqual(await promised(buyer.resume(h.id, h.approve)), result);
      assert.deepEqual(await buyer.status(h.id), result);
    }
    assert.deepEqual(await fresh.journal.read(), before);
    assert.deepEqual([h.approvals.length, h.calls.length], [decline ? 3 : 2, 2]);
  }
  const h = await setup(t);
  await assert.rejects(h.buyer.buy({...coords, version: '1'}, yes), /invalid_listing_coordinates/);
  await assert.rejects(h.buyer.buy(coords, yes, 'a'.repeat(1025)), /invalid_request/);
  await assert.rejects(h.buyer.status(randomUUID()), /unknown_purchase/);
  await assert.rejects(h.buyer.buy(coords, null), TypeError);
  await assert.rejects(h.buyer.buy(coords, async () => false), /first_approval_declined/);
  await assert.rejects(h.buyer.buy(coords, async () => { throw Error('declined'); }), /declined/);
  assert.equal(h.calls.length, 0);
});

test('the public engine refuses a Start receipt that does not match the purchase and makes no Pay call', async t => {
  const invalid = 'invalid_start_receipt', evidence = 'invalid_simulated_start_receipt';
  const cases = [[() => undefined], [() => 'missing'], [r => ({...r, kind: 'other'})], [r => ({...r, purchaseId: 'other'})],
    [r => ({...r, purchaseId: undefined})], [r => ({...r, writes: {...r.writes, extra: {}}})],
    [r => ({...r, reservedMaximumOs: '01'})], [r => ({...r, actualFeeOs: '00'})], [r => ({...r, actualFeeOs: '1'}), evidence]];
  for (const key of ['delegation', 'identityPresentation', 'agreementSignature', 'agreementAnchor']) {
    const signature = key === 'agreementAnchor' ? 'transactionHash' : 'signature';
    cases.push([r => { delete r.writes[key]; return r; }], [r => { r.writes[key] = null; return r; }],
      [r => { r.writes[key].state = 1; return r; }], [r => { r.writes[key].state = 'other'; return r; }, evidence],
      [r => { r.writes[key][signature] = 'other'; return r; }, evidence]);
  }
  for (const [alter, message = invalid] of cases) {
    const h = await setup(t), start = h.inner.start;
    h.inner.start = async (...args) => alter(await start(...args));
    await assert.rejects(h.buy(), {message});
    const {buyer} = await h.reopen();
    await assert.rejects(buyer.resume(h.id, h.approve), /start_outcome_unknown_reconcile/);
    assert.deepEqual(saved(h), [stages[0], stages[1], stages[1]]);
    assert.deepEqual([h.approvals.length, h.calls.length], [1, 1]);
  }
  const h = await setup(t);
  await h.buy();
  assert.deepEqual(h.calls.map(c => c.method), ['start', 'purchase']);
});

test('the recording wallet captures each start and purchase call before the wallet runs', async () => {
  const failure = Error('decline'), first = {value: 1}, result = {};
  const inner = {other: {}, start(a) { assert.equal(calls.length, 1); assert.equal(a, first); return result; },
    purchase() { assert.equal(calls.length, 2); throw failure; }};
  const {wallet, calls} = recordWalletCalls(inner);
  assert.ok(Object.isFrozen(wallet));
  assert.equal(wallet.other, inner.other);
  assert.equal(await wallet.start(first, 2), result);
  first.value++;
  await assert.rejects(wallet.purchase(3), e => e === failure);
  await assert.rejects(wallet.start(yes), {name: 'DataCloneError'});
  assert.deepEqual(calls, [{method: 'start', args: [{value: 1}, 2]}, {method: 'purchase', args: [3]}]);
  for (const bad of [null, 1, {start: yes}, {purchase: yes}]) assert.throws(() => recordWalletCalls(bad),
    {name: 'TypeError', message: 'recording wallet needs start and purchase functions'});
});

test('the engine passes the real budget check base units and starts once', async t => {
  const h = await setup(t), wallet = await keystore(h), observed = [];
  h.budget = (...args) => { observed.push(args); return wallet.checkBudget(...args); };
  await assert.rejects(h.buy(), /purchase_reservation_invalid/);
  const terms = h.approvals[0].view.terms;
  assert.deepEqual(observed, [undefined,undefined,undefined,h.id].map(id => [terms, '300000000', 0n, id]));
  for (const args of observed) await assert.rejects(wallet.exactCheck(...args), {code: 'purchase_storage_reserve_required'});
  assert.deepEqual(wallet.ledger.keyedAll(), []);
  assert.deepEqual(h.calls.map(c => c.method), ['start']);
  assert.deepEqual(saved(h), [...stages.slice(0,4), 'pay_refused']);
});

test('a real budget refusal stops Start', async t => {
  for (const index of [1,2,3]) for (const wrongUnits of [true,false]) {
    const h = await setup(t), wallet = await keystore(h, wrongUnits ? 2_600_000_000n : 1_300_000_000n);
    const passing = await keystore(h);
    let count = 0;
    h.budget = (...args) => {
      if (++count < index) return passing.checkBudget(...args);
      if (wrongUnits) args[1] = '0.3';
      return wallet.checkBudget(...args);
    };
    await assert.rejects(h.buy(), {message: wrongUnits ? 'purchase_authority_refused' :
      "This purchase plus fees (1.300000001 DEM) exceeds today's remaining limit (1.3 DEM)"});
    assert.deepEqual([h.approvals.length, h.calls.length, count], [index === 1 ? 0 : 1, 0, index]);
    assert.deepEqual(saved(h), [stages[0], 'refused']);
  }
});

const stops = [['KILL'], ['STOP'], ['KILL', 'STOP']];
// `index` is the last budget call that may be made. The exact number of budget calls and approvals
// shows which check stopped the step, so a later check cannot hide a missing earlier one.
async function interrupt(t, step, point, change, index = step * 3) {
  const h = await setup(t), wallet = await keystore(h);
  const reached = Promise.withResolvers(), release = Promise.withResolvers();
  let count = 0;
  const pause = async () => { reached.resolve(); await release.promise; };
  h.budget = async (...args) => {
    const hold = ++count === index && point === 'budget';
    if (hold && !change) await pause();
    // Only Pay stands in for a reservation that the simulated Start cannot issue.
    if (args[3] === undefined) await wallet.checkBudget(...args);
    if (hold && change) await pause();
  };
  const entry = step === 1 ? 1 : 4;
  const pausedSave = {save: stages[entry], entry: stages[entry - 1]}[point];
  h.afterSave = async row => { if (row.status === pausedSave) await pause(); };
  const operation = h.buy();
  const prior = stages.slice(0, entry + Number(point === 'save'));
  await paused(operation, reached, release, async () => {
    // Drain queued continuations while the answer is still withheld.
    await setImmediate();
    assert.equal(count, index);
    assert.equal(h.calls.length, step - 1);
    assert.deepEqual(saved(h), prior);
    assert.equal((await h.journal.read()).revision, prior.length);
    if (change === 'expiry' && point === 'budget') h.expireDuringRead = true;
    if (change === 'expiry' && point !== 'budget') h.time = h.offer.expiresAt;
    if (change === 'deadline') h.time = h.offer.expiresAt;
    if (change === 'listing') h.verified.listing.pricing.price.amount = '2';
    if (stops.includes(change)) for (const marker of change) fs.writeFileSync(join(h.stateDir, marker), '');
  });
  if (!change) {
    assert.equal((await operation).status, stages[5]);
    assert.deepEqual(h.calls.map(c => c.method), ['start', 'purchase']);
    assert.deepEqual(saved(h), stages);
  } else {
    const message = stops.includes(change) ? 'Writes are stopped' : change === 'listing' ? 'quote_changed' :
      change === 'deadline' ? 'quote_expired_or_unbounded' : EXPIRED;
    await assert.rejects(operation, {message});
    assert.equal(count, index);
    // The first answer comes before the approval; a changed or expired Listing then stops before it is asked.
    const asked = point === 'budget' ? index % 3 !== 1 || change === 'expiry' || stops.includes(change) : point === 'save';
    assert.equal(h.approvals.length, step - 1 + Number(asked));
    assert.equal(h.calls.length, step - 1);
    assert.deepEqual(saved(h), [...prior, step === 1 ? 'refused' : 'pay_refused']);
    assert.equal((await h.journal.read()).revision, prior.length + 1);
  }
}

test('an unanswered budget check holds Start and Pay', async t => {
  for (let index = 1; index <= 6; index++) await interrupt(t, index <= 3 ? 1 : 2, 'budget', null, index);
});

test('expiry, a changed Listing or a stop during the budget check stops the wallet step', async t => {
  for (const step of [1,2]) {
    for (const change of ['expiry',...stops]) await interrupt(t, step, 'entry', change, step * 3 - 3);
    for (let index = step * 3 - 2; index <= step * 3; index++) {
      for (const change of ['expiry','listing',...stops,'deadline']) await interrupt(t, step, 'budget', change, index);
    }
    for (const change of [null,'expiry',...stops]) await interrupt(t, step, 'save', change);
  }
});
