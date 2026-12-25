// The checks that decide whether a purchase may start or go on. Journals, stores and the client's purchase service are the real
// ones on real files; the network and the seller are scripted. Nothing here signs or sends.
import { client, createWorld, MODE, prepare } from './purchase-world.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { CREATE_STORAGE_RESERVE_OS, OperationError, PAID_WRITE_FEE_CEILING_OS } from '@kynesyslabs/dacs-client';
import { addBinding, addIntent, closeSlots, keptRequest, largestRest, markIssued, MAX_APPROVAL_SECTION_BYTES } from '../../src/approval-records.mjs';
import { assertDailyLimit } from '../../src/daily-limit.mjs';
import { archivableStages, createPurchaseJournal, PURCHASE_JOURNAL_MAX_BYTES, purchaseRoom, requireRoom } from '../../src/journal.mjs';
import { approvalRecordHasRoom, createPurchaseGates, gateRefusalText, purchaseInput, walletBlockedText } from '../../src/purchase-gates.mjs';
import { assertPurchaseRpcEndpoint } from '../../src/rpc-binding.mjs';
import * as sellerClient from '../../src/seller-client.mjs';
import { approvalsOf, filesOf, fillTo, finish, idOf, leaveRoom, openWorld, paidRequest } from './approval-archive-child.mjs';

const seller = 'did:demos:agent:' + 'a'.repeat(64), request = Object.freeze({ listingId: 'fixture-report', version: 1, seller });
const ANCHOR = '1:anchor-create', PAYMENT = '2:payment', bytesOf = value => Buffer.byteLength(JSON.stringify(value));
const unused = name => () => assert.fail(`${name} was called`);
const thrown = run => { try { run(); } catch (error) { return error; } return assert.fail('no refusal'); };
const rejected = promise => promise.then(() => assert.fail('no refusal'), error => error);
const gatesOver = (journal, more = {}) => createPurchaseGates({ service: { prepare: unused('prepare') }, journal, assertPayeeAllowed: unused('payee'), ...more });

/** A journal on its own real file. `again()` opens the same file anew, as another process does. */
async function openJournal(t) {
  const dir = mkdtempSync(join(tmpdir(), 'purchase-gates-')), keystorePath = join(dir, 'wallet'), again = () => createPurchaseJournal({ keystorePath });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(keystorePath, '{}');
  const journal = again(), file = keystorePath + '.purchases.json';
  await journal.open();
  return { journal, again, file, bytes: () => readFileSync(file, 'utf8') };
}

/** Save the approvals and paid requests of one purchase as its steps do, then claim the writes named in `issued`. */
async function record(journal, id, { issued = [], closed = false, entry, rows = [] } = {}) {
  await journal.withLock(async owner => {
    const { approval1, approval2 } = approvalsOf(id), writes = [paidRequest(id, 'anchor-create'), paidRequest(id, 'payment')];
    const save = change => journal.updateApprovals(owner, change);
    await save(section => writes.reduce((next, write) => addIntent(next, { purchaseId: id, slot: write.slot, kept: keptRequest(write) }),
      [approval1, approval2].reduce((next, binding, at) => addBinding(next, { purchaseId: id, approval: at + 1, binding }), section)));
    if (issued.length) await save(section => issued.reduce((next, slot) => markIssued(next, { purchaseId: id, slot }), section));
    if (closed) {
      const closedRevision = journal.liveView().revision + 1;
      await save(section => [1, 2].reduce((next, approval) => closeSlots(next, { purchaseId: id, approval, closedRevision }), section));
    }
  });
  if (entry || rows.length) await journal.update(document => {
    if (entry) document.entries[id] = { agreementAnchor: 'approved', payment: 'approved', ...entry };
    if (entry?.payment === 'issued') document.active = id;
    if (rows.length) (document.settlementIntents ??= []).push(...rows);
  });
}
const settled = (purchaseId, stage, state = 'done') => ({ stage, key: `${purchaseId}:${stage}`, purchaseId, intentId: `${purchaseId}:${stage}`,
  settlementId: `${purchaseId}:${stage}`, release: true, retained: { priceOs: '0', networkFeeOs: '0', storageFeeOs: '0' }, historySeq: 1, expectedRevision: 1,
  state, ...state === 'closed-refused' && { code: 'settlement_refused' } });

/** Require the whole blocked-wallet refusal: which purchase, which stage, and the text a person reads. */
function expectBlocked(error, id, stage, paying = false) {
  assert.ok(error instanceof OperationError, String(error));
  assert.equal(error.code, 'purchase_wallet_blocked');
  assert.deepEqual(error.details, { blockingPurchaseId: id, stage, paying });
  assert.ok(Object.isFrozen(error.details));
  assert.equal(error.message, walletBlockedText(id, stage, paying));
  assert.equal(gateRefusalText(error), error.message);
}

test('a purchase request has one spelling and every other form names its field', () => {
  for (const flag of ['newPurchase', 'new_purchase']) {
    for (const [more, newPurchase] of [[{}, false], [{ [flag]: false }, false], [{ [flag]: true }, true]]) {
      const input = purchaseInput({ ...request, ...more }, flag);
      assert.deepEqual(input, { ...request, newPurchase });
      assert.ok(Object.isFrozen(input));
    }
  }

  const id = 'listingId is not a valid Listing ID.', who = "seller must be the seller's full lowercase identity.", version = 'version must be a whole number of at least 1.';
  const extra = 'The request has a field that this tool does not know.', flagText = 'new_purchase must be true or false.', secret = 'private-value';
  for (const [change, fields, ...sentences] of [
    [{ listingId: undefined }, [['listingId', 'missing']], 'listingId is missing.'],
    [{ version: undefined }, [['version', 'missing']], 'version is missing.'],
    [{ seller: undefined }, [['seller', 'missing']], 'seller is missing.'],
    ...['..', '', 'a b', 7, null, `${secret}/`].map(listingId => [{ listingId }, [['listingId', 'wrong']], id]),
    ...['1', 0, 1.5, -1, null, 2 ** 53].map(value => [{ version: value }, [['version', 'wrong']], version]),
    ...[`${seller}?foo=bar`, seller.toUpperCase(), 'demo-seller', '', null, [seller]].map(value => [{ seller: value }, [['seller', 'wrong']], who]),
    ...['true', 1, null].map(value => [{ new_purchase: value }, [['new_purchase', 'wrong']], flagText]),
    [{ mode: 'keystore' }, [[null, 'extra']], extra],
    [{ newPurchase: true }, [[null, 'extra']], extra],
    [{ mode: secret, [secret]: secret }, [[null, 'extra']], extra],
    ...['toString', 'constructor'].map(name => [{ [name]: 1 }, [[null, 'extra']], extra]),
    [{ seller: secret, listingId: undefined }, [['listingId', 'missing'], ['seller', 'wrong']], 'listingId is missing.', who],
    [{ [secret]: 1, new_purchase: secret, version: 0 }, [['version', 'wrong'], ['new_purchase', 'wrong'], [null, 'extra']], version, flagText, extra],
  ]) {
    const error = thrown(() => purchaseInput({ ...request, ...change }, 'new_purchase')), rows = fields.map(([field, problem]) => ({ field, problem }));
    assert.ok(error instanceof OperationError);
    assert.equal(error.code, 'buy_input_invalid');
    assert.deepEqual(error.details, { fields: rows });
    assert.ok([error.details, error.details.fields, ...error.details.fields].every(Object.isFrozen));
    assert.equal(error.message, [...sentences, 'Nothing was signed or paid.'].join(' '));
    assert.equal(gateRefusalText(error), error.message);
    assert.doesNotMatch(JSON.stringify([error.message, error.details, error.stack]), /private-value|foo=bar|demo-seller|keystore/);
  }
  assert.deepEqual(thrown(() => purchaseInput({ version: 1, seller }, 'newPurchase')).details.fields, [{ field: 'listingId', problem: 'missing' }]);
  for (const args of [undefined, null, 'text', []]) assert.equal(thrown(() => purchaseInput(args, 'newPurchase')).code, 'buy_input_invalid');

  // ID form: only for new_purchase, plain own enumerable data object with purchaseId alone.
  const validId = idOf(1);
  const idInput = purchaseInput({ purchaseId: validId }, 'new_purchase');
  assert.deepEqual(idInput, { purchaseId: validId });
  assert.ok(Object.isFrozen(idInput));
  assert.deepEqual(purchaseInput(Object.assign(Object.create(null), { purchaseId: validId }), 'new_purchase'), { purchaseId: validId });

  for (const badId of ['', 1, null, {}, undefined, '550e8400-e29b-41d4-a716-446655440000', 'bad_' + 'a'.repeat(16), validId.toUpperCase(), validId + ' ']) {
    const err = thrown(() => purchaseInput({ purchaseId: badId }, 'new_purchase'));
    assert.ok(err instanceof OperationError);
    assert.equal(err.code, 'purchase_id_invalid', String(badId));
  }

  let getterRan = false;
  const accessor = Object.defineProperty({}, 'purchaseId', { enumerable: true, get() { getterRan = true; return validId; } });
  const nonEnum = Object.defineProperty({}, 'purchaseId', { enumerable: false, value: validId });
  const withSym = { purchaseId: validId, [Symbol('s')]: 1 };
  const inherited = Object.create({ purchaseId: validId });
  const inheritedWithCoords = Object.assign(Object.create({ purchaseId: validId }), request);
  const arrWithId = Object.assign([], { purchaseId: validId });
  for (const mixed of [
    { purchaseId: validId, listingId: request.listingId },
    { purchaseId: validId, version: request.version },
    { purchaseId: validId, seller: request.seller },
    { purchaseId: validId, new_purchase: false },
    { purchaseId: validId, new_purchase: true },
    { purchaseId: validId, newPurchase: false },
    { purchaseId: validId, newPurchase: true },
    { purchaseId: validId, extra: 1 },
    { purchaseId: validId, ...request },
    accessor, nonEnum, withSym, inherited, inheritedWithCoords, arrWithId,
  ]) {
    const err = thrown(() => purchaseInput(mixed, 'new_purchase'));
    assert.ok(err instanceof OperationError);
    assert.equal(err.code, 'buy_input_invalid');
    assert.deepEqual(err.details, { fields: [{ field: null, problem: 'extra' }] });
    assert.ok([err.details, err.details.fields, err.details.fields[0]].every(Object.isFrozen));
  }
  assert.equal(getterRan, false);
  // Direct buyer.buy spelling ('newPurchase') stays Listing-only and refuses a purchaseId.
  const directErr = thrown(() => purchaseInput({ purchaseId: validId }, 'newPurchase'));
  assert.equal(directErr.code, 'buy_input_invalid');
  assert.deepEqual(directErr.details.fields, [
    { field: 'listingId', problem: 'missing' }, { field: 'version', problem: 'missing' },
    { field: 'seller', problem: 'missing' }, { field: null, problem: 'extra' },
  ]);
});

test('refusal texts come from the closed code and details and never from the message of an error', () => {
  const id = idOf(1), secret = 'private-value', error = (code, details) => new OperationError(code, secret, details);
  const unpaid = 'Nothing was signed or paid for this new request.', paying = "Nothing was signed or paid for this purchase's payment. The fee for starting it was already spent.";
  const texts = {
    payment: `This wallet is blocked by an unfinished payment for purchase ${id}. That payment may or may not have been sent, so no new payment can start from this wallet. Check it with dacs_purchase_status and that purchase ID. If the network shows that it was paid, restart this server to free the wallet. If it was never sent, this version cannot free the wallet. You can buy with another wallet. `,
    anchor: `This wallet is blocked by purchase ${id}. Its order record may or may not have been sent, so no new purchase can start from this wallet. Check it with dacs_purchase_status and that purchase ID. If the network shows what happened to it, the wallet is free again. If it was never sent, restart this server and try again: the wallet is free if the saved records prove that. You can buy with another wallet. `,
  };
  for (const [stage, text] of Object.entries(texts)) for (const [flag, end] of [[false, unpaid], [true, paying]]) {
    assert.equal(walletBlockedText(id, stage, flag), text + end);
    assert.equal(gateRefusalText(error('purchase_wallet_blocked', { blockingPurchaseId: id, stage, paying: flag })), text + end);
  }
  const blocked = { blockingPurchaseId: id, stage: 'payment', paying: false }, wrong = { field: 'seller', problem: 'wrong' };
  for (const value of [undefined, null, 'purchase_wallet_blocked', Error(secret), error('private_code', blocked), error('purchase_charge_cap'), error('purchase_wallet_blocked'),
    ...[{ blockingPurchaseId: secret }, { blockingPurchaseId: undefined }, { stage: secret }, { stage: 'constructor' }, { paying: undefined }]
      .map(change => error('purchase_wallet_blocked', { ...blocked, ...change })),
    ...[undefined, secret, [], [null], [{ field: secret, problem: 'missing' }], [{ field: 'seller', problem: secret }], [wrong, { field: null, problem: 'missing' }]]
      .map(fields => error('buy_input_invalid', { fields })),
    { get code() { throw Error(secret); } }]) assert.equal(gateRefusalText(value), null);
});

test('a paid write that may have left blocks every new purchase until the chain has answered', async t => {
  const a = idOf(5), b = idOf(6), anchor = { issued: [ANCHOR] }, payment = { issued: [PAYMENT] }, both = { issued: [ANCHOR, PAYMENT] };
  const blocks = {
    'order record claimed': [anchor, 'anchor'],
    'payment claimed': [payment, 'payment'],
    'payment before order record': [both, 'payment'],
    'both approvals closed': [{ ...both, closed: true }, 'payment'],
    'entry payment issued, although its settlement is saved': [{ ...payment, entry: { payment: 'issued' }, rows: [settled(a, 'payment')] }, 'payment'],
    'order record claimed, its settlement open': [{ ...anchor, rows: [settled(a, 'anchor', 'open')] }, 'anchor'],
    'order record claimed, its settlement refused': [{ ...anchor, rows: [settled(a, 'anchor', 'closed-refused')] }, 'anchor'],
    'order record claimed, only the payment settled': [{ ...anchor, rows: [settled(a, 'payment')] }, 'anchor'],
    'payment claimed, only the order record settled': [{ ...payment, rows: [settled(a, 'anchor')] }, 'payment'],
    'payment claimed, the order record read back': [{ ...both, entry: { agreementAnchor: 'done' } }, 'payment'],
    'order record claimed, another purchase settled': [{ ...anchor, rows: [settled(b, 'anchor')] }, 'anchor'],
    'entry says the order record failed': [{ ...anchor, entry: { agreementAnchor: 'failed', payment: 'failed' } }, 'anchor'],
  };
  for (const [name, [state, stage]] of Object.entries(blocks)) await t.test(name, async t => {
    const { journal, again, bytes } = await openJournal(t);
    await record(journal, a, state);
    const before = bytes();
    for (const each of [journal, again()]) {
      const gates = gatesOver(each);
      expectBlocked(await rejected(gates.beforeNew()), a, stage);
      for (const paying of [false, true]) expectBlocked(await rejected(each.withLock(() => gates.freeFor(b, { paying }))), a, stage, paying);
      await each.withLock(() => gates.freeFor(a, { paying: true }));
    }
    assert.equal(bytes(), before);
  });

  const free = {
    'nothing saved': null,
    'both writes only approved': {},
    'order record settled': { ...anchor, rows: [settled(a, 'anchor')] },
    'order record read back': { ...anchor, entry: { agreementAnchor: 'done' } },
    'both settled': { ...both, closed: true, rows: [settled(a, 'anchor'), settled(a, 'payment')] },
  };
  for (const [name, state] of Object.entries(free)) await t.test(name, async t => {
    const { journal, again } = await openJournal(t);
    if (state) await record(journal, a, state);
    for (const each of [journal, again()]) {
      await gatesOver(each).beforeNew();
      await each.withLock(() => gatesOver(each).freeFor(b, { paying: false }));
    }
  });

  for (const [slot, stage] of [[ANCHOR, 'anchor'], [PAYMENT, 'payment']]) await t.test(`${stage}: a paid slot saved without its state counts as claimed`, async t => {
    const { journal, again, file, bytes } = await openJournal(t);
    await record(journal, a);
    const document = JSON.parse(bytes());
    delete document.useIntents[a][slot].writeState;
    writeFileSync(file, JSON.stringify(document));
    expectBlocked(await rejected(gatesOver(again()).beforeNew()), a, stage);
  });

  // Snapshots that no card writes today. The journal hands over what is saved, and an unfinished write blocks in any form.
  const slot = (name, writeState) => ({ useIntents: { [a]: { [name]: { ...writeState && { writeState } } } } });
  for (const [name, [snapshot, stage]] of Object.entries({
    'an issued payment without a paid slot': [{ entries: { [a]: { payment: 'issued' } } }, 'payment'],
    'an issued order record without a paid slot': [{ entries: { [a]: { agreementAnchor: 'issued' } } }, 'anchor'],
    'an issued order record beside an approved slot': [{ entries: { [a]: { agreementAnchor: 'issued' } }, ...slot(ANCHOR, 'approved') }, 'anchor'],
    'a paid slot in an unknown state': [{ entries: {}, ...slot(PAYMENT, 'later') }, 'payment'],
    'an order slot in an unknown state': [{ entries: {}, ...slot(ANCHOR, 'later') }, 'anchor'],
  })) await t.test(name, async () => {
    const gates = gatesOver({ read: () => snapshot, withLock: work => work({}) });
    expectBlocked(await rejected(gates.beforeNew()), a, stage);
    for (const paying of [false, true]) expectBlocked(await rejected(gates.freeFor(b, { paying })), a, stage, paying);
    await gates.freeFor(a, { paying: true });
  });

  await t.test('several blocking purchases are named in one fixed order', async t => {
    const { journal } = await openJournal(t), c = idOf(7), gates = gatesOver(journal);
    for (const [id, state] of [[c, payment], [b, payment], [a, anchor]]) await record(journal, id, state);
    expectBlocked(await rejected(gates.beforeNew()), b, 'payment');
    expectBlocked(await rejected(journal.withLock(() => gates.freeFor(b, { paying: false }))), c, 'payment');
    await journal.update(document => { document.settlementIntents = [settled(b, 'payment'), settled(c, 'payment')]; });
    expectBlocked(await rejected(gates.beforeNew()), a, 'anchor');
  });

  await t.test('of two purchases that both started, the second is refused once the first has claimed its write', async t => {
    const { journal, again } = await openJournal(t), other = again(), first = gatesOver(journal), second = gatesOver(other);
    await first.beforeNew();
    await second.beforeNew();
    await record(journal, a, anchor);
    expectBlocked(await rejected(other.withLock(() => second.freeFor(b, { paying: false }))), a, 'anchor');
    await journal.withLock(() => first.freeFor(a, { paying: false }));
  });

  await t.test('one read under the wallet lock, and a journal that cannot be read is never free', async t => {
    const { journal, again, file } = await openJournal(t), events = [];
    const watched = { read: () => { events.push('read'); return journal.read(); },
      withLock: work => journal.withLock(async owner => { events.push('locked'); try { return await work(owner); } finally { events.push('released'); } }) };
    await gatesOver(watched).beforeNew();
    assert.deepEqual(events, ['locked', 'read', 'released']);
    writeFileSync(file, '{"version":3');
    const each = again(), gates = gatesOver(each);
    assert.equal((await rejected(gates.beforeNew())).code, 'purchase_journal_unreadable');
    assert.equal((await rejected(each.withLock(() => gates.freeFor(b, { paying: true })))).code, 'purchase_journal_unreadable');
  });

  await t.test('a stage settled by the reservation lane is free, and only that stage', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'purchase-gates-lane-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const w = await openWorld(dir), gates = gatesOver(w.journal);
    await w.journal.withLock(async owner => {
      await w.guard.recordApproval1(owner, approvalsOf(a, { now: w.now }).approval1);
      await w.lane.reserveForPurchase(owner, { purchaseId: a, priceOs: 1n, storageReserveOs: 1n });
      const { approval2 } = approvalsOf(a, { now: w.now }), writes = [paidRequest(a, 'anchor-create'), paidRequest(a, 'payment')];
      await w.journal.updateApprovals(owner, section => writes.reduce((next, write) => addIntent(next, { purchaseId: a, slot: write.slot, kept: keptRequest(write) }),
        addBinding(section, { purchaseId: a, approval: 2, binding: approval2 })));
      await w.journal.updateApprovals(owner, section => writes.reduce((next, { slot }) => markIssued(next, { purchaseId: a, slot }), section));
    });
    expectBlocked(await rejected(gates.beforeNew()), a, 'payment');
    await w.journal.withLock(owner => w.settle(owner, a, 'payment'));
    expectBlocked(await rejected(gates.beforeNew()), a, 'anchor');
    await w.journal.withLock(owner => w.settle(owner, a, 'anchor'));
    await gates.beforeNew();
  });
});

/** Fill the approval records with running purchases to exactly `bytes`. Their notes repeat `letter`. */
async function fillSection(journal, bytes, letter) {
  const width = Buffer.byteLength(letter);
  await journal.withLock(owner => journal.updateApprovals(owner, section => {
    for (let n = 8001, left; (left = bytes - bytesOf(section)) > 0; n++) {
      const bind = size => {
        const { approval1 } = approvalsOf(idOf(n));
        approval1.agreement.parties[0].note = letter.repeat(Math.floor(size / width)) + 'x'.repeat(size % width);
        return addBinding(section, { purchaseId: idOf(n), approval: 1, binding: approval1 });
      };
      section = bind((left > 55_000 ? 50_000 : left) - (bytesOf(bind(0)) - bytesOf(section)));
    }
    return section;
  }));
}

function dirBytes(dir, prefix = '') {
  const out = {};
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name, full = join(dir, entry.name);
    if (entry.isDirectory()) Object.assign(out, dirBytes(full, rel));
    else out[rel] = readFileSync(full);
  }
  return out;
}

test('a full approval record refuses before a new purchase and a blocked wallet is named first', async t => {
  const sectionOf = ({ approvals = {}, useIntents = {} }) => ({ approvals, useIntents });
  await t.test('an empty record has room', async t => {
    const { journal } = await openJournal(t), snapshot = await journal.read();
    assert.equal(approvalRecordHasRoom(snapshot), true);
    assert.equal(approvalRecordHasRoom({ ...snapshot, approvals: {}, useIntents: {} }), true);
  });
  for (const [name, bound] of [['approval records', 'section'], ['whole journal', 'file']]) for (const over of [0, 1]) await t.test(`${name}, ${over} byte over the edge`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'purchase-gates-room-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const w = await openWorld(dir), nextId = idOf(99), gates = gatesOver(w.journal);
    if (bound === 'section') {
      const edge = MAX_APPROVAL_SECTION_BYTES - largestRest(await w.journal.read(), nextId).section;
      await fillSection(w.journal, edge + over, 'é');
      const section = sectionOf(await w.journal.read());
      assert.equal(bytesOf(section), edge + over);
      assert.ok(JSON.stringify(section).length < edge - 100_000, 'counted as characters it would fit');
    } else {
      await w.journal.withLock(owner => leaveRoom(w.journal, owner, nextId, { bound: 'file', short: over }));
    }
    const snapshot = await w.journal.read(), rest = largestRest(snapshot, nextId), before = dirBytes(dir);
    const free = { section: MAX_APPROVAL_SECTION_BYTES - bytesOf(sectionOf(snapshot)) - rest.section, file: PURCHASE_JOURNAL_MAX_BYTES - bytesOf(snapshot) - rest.section - rest.other };
    assert.equal(free[bound] + over, 0);
    assert.ok(free[bound === 'section' ? 'file' : 'section'] > 0, 'only one bound is reached');
    assert.equal(approvalRecordHasRoom(snapshot), !over);
    if (!over) {
      await gates.beforeNew();
      assert.deepEqual(dirBytes(dir), before);
      await w.journal.withLock(owner => finish(w, owner, nextId, { settle: w.settle }));
      const saved = await w.journal.read();
      assert.equal(saved.approvals[nextId][1].closed, true);
      assert.equal(saved.approvals[nextId][2].closed, true);
      assert.equal(saved.settlementIntents.filter(row => row.purchaseId === nextId && row.state === 'done').length, 2);
    } else {
      const error = await rejected(gates.beforeNew());
      assert.ok(error instanceof OperationError);
      assert.equal(error.code, 'approval_record_full');
      assert.equal(error.message, 'approval_record_full');
      assert.equal(thrown(() => requireRoom(snapshot, nextId)).code, 'purchase_history_full');
      assert.deepEqual(dirBytes(dir), before);
      if (bound === 'file') {
        await record(w.journal, idOf(5), { issued: [ANCHOR] });
        assert.equal(approvalRecordHasRoom(await w.journal.read()), false);
        expectBlocked(await rejected(gates.beforeNew()), idOf(5), 'anchor');
      }
    }
  });

  await t.test('finished purchases past the bound pass beforeNew unchanged and approval 1 moves them to start the next purchase', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'purchase-gates-finished-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const w = await openWorld(dir), gates = gatesOver(w.journal);
    let count = 0;
    while (purchaseRoom(await w.journal.read(), idOf(count + 1)).room) {
      count++;
      await w.journal.withLock(owner => finish(w, owner, idOf(count), { padding: 60_000, settle: w.settle }));
    }
    const nextId = idOf(count + 1), saved = await w.journal.read(), before = dirBytes(dir);
    assert.ok(count > 0);
    assert.equal(Object.keys(saved.approvals).length, count);
    assert.equal(Object.values(saved.approvals).every(records => Object.values(records).every(record => record.closed)), true);
    assert.equal(purchaseRoom(saved, nextId).room, false);
    assert.equal(approvalRecordHasRoom(saved), true);
    await gates.beforeNew();
    assert.deepEqual(dirBytes(dir), before);
    await w.journal.withLock(owner => w.guard.recordApproval1(owner, approvalsOf(nextId, { now: w.now }).approval1));
    const after = await w.journal.read(), { moved } = JSON.parse(readFileSync(filesOf(dir).archive, 'utf8'));
    assert.deepEqual(Object.keys(moved).sort(), Array.from({ length: count }, (_, i) => idOf(i + 1)));
    assert.deepEqual(Object.keys(after.approvals), [nextId]);
  });

  await t.test('a closed purchase with the first synthetic ID does not hide a full journal', async t => {
    // When idOf(0) cannot move (it is active), it stays counted and stays in the used-ID set.
    const dir = mkdtempSync(join(tmpdir(), 'purchase-gates-id0-kept-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const w = await openWorld(dir);
    await w.journal.withLock(async owner => {
      await finish(w, owner, idOf(0), { settle: w.settle });
      await w.journal.updateUnderOwner(owner, doc => {
        doc.entries[idOf(0)] = { agreementAnchor: 'done', payment: 'done' };
        doc.active = idOf(0);
      });
      await leaveRoom(w.journal, owner, idOf(99), { bound: 'section', short: 1 });
    });
    assert.equal(approvalRecordHasRoom(await w.journal.read()), false);
    assert.equal((await rejected(gatesOver(w.journal).beforeNew())).code, 'approval_record_full');

    // When idOf(0) can move, moving it frees room in the approval section, while idOf(0) still stays in the used-ID set.
    const movableDir = mkdtempSync(join(tmpdir(), 'purchase-gates-id0-move-'));
    t.after(() => rmSync(movableDir, { recursive: true, force: true }));
    const m = await openWorld(movableDir);
    await m.journal.withLock(async owner => {
      await finish(m, owner, idOf(0), { settle: m.settle });
      await m.journal.updateUnderOwner(owner, doc => { doc.entries[idOf(0)] = { agreementAnchor: 'done', payment: 'done' }; });
      await leaveRoom(m.journal, owner, idOf(99), { bound: 'section', short: 1 });
    });
    const before = dirBytes(movableDir);
    assert.equal(approvalRecordHasRoom(await m.journal.read()), true);
    await gatesOver(m.journal).beforeNew();
    assert.deepEqual(dirBytes(movableDir), before);

    // Fill the file to 1 byte short of a new purchase AFTER idOf(0) moves and leaves its seal.
    // Reusing idOf(0) would skip entry/reservation/settlement allowances and falsely report room.
    const saved = await m.journal.read(), nextRev = { ...saved, revision: saved.revision + 1 };
    const afterMove = { ...nextRev, approvals: Object.fromEntries(Object.entries(saved.approvals).filter(([k]) => k !== idOf(0))),
      useIntents: Object.fromEntries(Object.entries(saved.useIntents).filter(([k]) => k !== idOf(0))), approvalArchive: '0'.repeat(64) };
    const rest = largestRest(afterMove, idOf(1));
    const exactFile = PURCHASE_JOURNAL_MAX_BYTES - rest.section - rest.other;
    const growBy = exactFile - bytesOf(afterMove) + 1;
    await fillTo(m.journal, bytesOf(nextRev) + growBy);
    assert.equal(approvalRecordHasRoom(await m.journal.read()), false);
    assert.equal((await rejected(gatesOver(m.journal).beforeNew())).code, 'approval_record_full');
  });

  await t.test('open, active, issued and open-amount purchases are always counted, and the archive seal is counted', async t => {
    const cases = {
      'open approval': async (w, id) => {
        await w.journal.withLock(owner => w.guard.recordApproval1(owner, approvalsOf(id, { now: w.now }).approval1));
      },
      'active closed purchase': async (w, id) => {
        await w.journal.withLock(owner => finish(w, owner, id, { settle: w.settle }));
        await w.journal.update(doc => { doc.entries[id] = { agreementAnchor: 'done', payment: 'done' }; doc.active = id; });
      },
      'issued payment entry': async (w, id) => {
        await w.journal.withLock(owner => finish(w, owner, id, { settle: w.settle }));
        await w.journal.update(doc => { doc.entries[id] = { agreementAnchor: 'done', payment: 'issued' }; doc.active = id; });
      },
      'open reservation': async (w, id) => {
        await w.journal.withLock(owner => finish(w, owner, id, { settle: w.settle }));
        await w.journal.update(doc => {
          doc.reservations.push({ stage: 'anchor', key: JSON.stringify([id, 'anchor']), purchaseId: id, intentId: 'open-res', state: 'open',
            parts: { priceOs: '1', networkFeeOs: '0', storageFeeOs: '0' } });
        });
      },
      'open day move': async (w, id) => {
        const finished = idOf(11);
        await w.journal.withLock(async owner => {
          await finish(w, owner, id, { settle: w.settle });
          await finish(w, owner, finished, { settle: w.settle });
        });
        await w.journal.update(doc => {
          (doc.moves ??= []).push({ stage: 'payment', key: JSON.stringify([id, 'payment']), moveId: 'm1:payment', state: 'open' });
        });
        const snap = await w.journal.read();
        const section = sectionOf(snap), without = {
          approvals: Object.fromEntries(Object.entries(section.approvals).filter(([k]) => k !== finished)),
          useIntents: Object.fromEntries(Object.entries(section.useIntents).filter(([k]) => k !== finished)),
        };
        return { movable: finished, short: bytesOf(section) - bytesOf(without) + 1 };
      },
      'open settlement': async (w, id) => {
        const finished = idOf(11);
        await w.journal.withLock(async owner => {
          await finish(w, owner, id, { settle: w.settle });
          await finish(w, owner, finished, { settle: w.settle });
        });
        await w.journal.update(doc => {
          doc.settlementIntents.push(settled(id, 'payment', 'open'));
        });
        const snap = await w.journal.read();
        const section = sectionOf(snap), without = {
          approvals: Object.fromEntries(Object.entries(section.approvals).filter(([k]) => k !== finished)),
          useIntents: Object.fromEntries(Object.entries(section.useIntents).filter(([k]) => k !== finished)),
        };
        return { movable: finished, short: bytesOf(section) - bytesOf(without) + 1 };
      },
      'linked reservation without settlement': async (w, id) => {
        const finished = idOf(11);
        await w.journal.withLock(async owner => {
          await finish(w, owner, id, { stages: ['anchor'], issued: ['1:anchor-create'], settle: w.settle, operation: { status: 'cancelled' } });
          await finish(w, owner, finished, { settle: w.settle });
        });
        const snap = await w.journal.read();
        const section = sectionOf(snap), without = {
          approvals: Object.fromEntries(Object.entries(section.approvals).filter(([k]) => k !== finished)),
          useIntents: Object.fromEntries(Object.entries(section.useIntents).filter(([k]) => k !== finished)),
        };
        return { movable: finished, short: bytesOf(section) - bytesOf(without) + 1 };
      },
      'linked reservation with non-releasing settlement': async (w, id) => {
        await w.journal.withLock(owner => finish(w, owner, id, { stages: ['anchor'], issued: ['1:anchor-create'], settle: w.settle, operation: { status: 'cancelled' } }));
        await w.journal.update(doc => {
          doc.settlementIntents.push({ ...settled(id, 'payment', 'done'), release: false });
        });
      },
      'linked reservation with refused settlement': async (w, id) => {
        await w.journal.withLock(owner => finish(w, owner, id, { stages: ['anchor'], issued: ['1:anchor-create'], settle: w.settle, operation: { status: 'cancelled' } }));
        await w.journal.update(doc => {
          doc.settlementIntents.push(settled(id, 'payment', 'closed-refused'));
        });
      },
    };
    for (const [name, prepareCase] of Object.entries(cases)) await t.test(name, async st => {
      const dir = mkdtempSync(join(tmpdir(), 'purchase-gates-kept-'));
      st.after(() => rmSync(dir, { recursive: true, force: true }));
      const w = await openWorld(dir), target = idOf(10);
      const { movable = null, short = 1 } = await prepareCase(w, target) ?? {};
      await w.journal.withLock(owner => leaveRoom(w.journal, owner, idOf(99), { bound: 'section', short }));
      const before = dirBytes(dir), snapshot = await w.journal.read();
      assert.equal(archivableStages(snapshot, target, idOf(99)), null, name);
      if (movable) assert.notEqual(archivableStages(snapshot, movable, idOf(99)), null, `${name}: finished purchase stays movable`);
      assert.equal(approvalRecordHasRoom(snapshot), false, name);
      if (name === 'issued payment entry') assert.equal(approvalRecordHasRoom({ ...snapshot, active: null }), false, 'issued alone without active');
      else assert.equal((await rejected(gatesOver(w.journal).beforeNew())).code, 'approval_record_full', name);
      assert.deepEqual(dirBytes(dir), before, name);
    });

    // Archive seal (85 bytes) is counted when a movable purchase leaves a journal that had no seal yet.
    for (const over of [0, 1]) await t.test(`archive seal counted, ${over} byte over file bound`, async st => {
      const dir = mkdtempSync(join(tmpdir(), 'purchase-gates-seal-'));
      st.after(() => rmSync(dir, { recursive: true, force: true }));
      const w = await openWorld(dir);
      await w.journal.withLock(owner => finish(w, owner, idOf(10), { settle: w.settle }));
      const saved = await w.journal.read(), nextRev = { ...saved, revision: saved.revision + 1 };
      assert.equal('approvalArchive' in saved, false);
      const afterMove = { ...nextRev, approvals: {}, useIntents: {}, approvalArchive: '0'.repeat(64) };
      const rest = largestRest(afterMove, idOf(0));
      const growBy = PURCHASE_JOURNAL_MAX_BYTES - rest.section - rest.other - bytesOf(afterMove) + over;
      await fillTo(w.journal, bytesOf(nextRev) + growBy);
      const before = dirBytes(dir), snapshot = await w.journal.read();
      assert.equal(approvalRecordHasRoom(snapshot), !over);
      if (!over) await gatesOver(w.journal).beforeNew();
      else assert.equal((await rejected(gatesOver(w.journal).beforeNew())).code, 'approval_record_full');
      assert.deepEqual(dirBytes(dir), before);
    });
  });

  await t.test('refused before prepare with every file unchanged, and one byte below prepare and the journal take the whole purchase', async t => {
    for (const over of [1, 0]) {
      const world = await createWorld(t);
      await world.open();
      let prepared = 0;
      const service = { async prepare(input) { prepared++; return world.service.prepare(input); } };
      const gates = gatesOver(world.journal, { service }), nextId = idOf(99);
      await world.journal.withLock(owner => leaveRoom(world.journal, owner, nextId, { bound: 'file', short: over }));
      const before = dirBytes(world.dir);
      if (over) {
        const error = await rejected(gates.beforeNew());
        assert.ok(error instanceof OperationError);
        assert.equal(error.code, 'approval_record_full');
        assert.equal(prepared, 0);
        assert.deepEqual(dirBytes(world.dir), before);
      } else {
        await gates.beforeNew();
        assert.deepEqual(dirBytes(world.dir), before);
        const { operation: { id } } = await gates.prepare({ accountId: world.accountId, listingId: 'room-report', version: 1, seller: world.seller.party.claim, idempotencyKey: 'room-check' });
        assert.equal(prepared, 1);
        await world.journal.withLock(async owner => {
          const { approval1, approval2 } = approvalsOf(id), writes = [paidRequest(id, 'anchor-create'), paidRequest(id, 'payment')];
          await world.journal.updateApprovals(owner, section => addBinding(section, { purchaseId: id, approval: 1, binding: approval1 }), id);
          await world.journal.updateApprovals(owner, section => writes.reduce((next, write) => addIntent(next, { purchaseId: id, slot: write.slot, kept: keptRequest(write) }),
            addBinding(section, { purchaseId: id, approval: 2, binding: approval2 })), undefined, id);
          await world.journal.updateApprovals(owner, section => writes.reduce((next, { slot }) => markIssued(next, { purchaseId: id, slot }), section), undefined, id);
          const closedRevision = world.journal.liveView().revision + 1;
          await world.journal.updateApprovals(owner, section => [1, 2].reduce((next, approval) => closeSlots(next, { purchaseId: id, approval, closedRevision }), section), undefined, id);
        });
        await world.journal.update(document => {
          document.entries[id] = { agreementAnchor: 'done', payment: 'done' };
          (document.settlementIntents ??= []).push(settled(id, 'anchor'), settled(id, 'payment'));
        });
        const saved = await world.journal.read();
        assert.equal(saved.approvals[id][1].closed, true);
        assert.equal(saved.approvals[id][2].closed, true);
        assert.deepEqual(saved.entries[id], { agreementAnchor: 'done', payment: 'done' });
      }
    }
  });

  await t.test('an unreadable or missing journal keeps its own refusal without calling prepare', async t => {
    for (const [name, damage, code] of [
      ['corrupt JSON', file => writeFileSync(file, '{"version":3'), 'purchase_journal_unreadable'],
      ['missing file beside init marker', file => rmSync(file), 'purchase_journal_missing_reconciliation_required'],
      ['unknown field', file => writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), extra: true })), 'purchase_journal_field_unknown'],
    ]) {
      const { again, file } = await openJournal(t);
      damage(file);
      assert.equal((await rejected(gatesOver(again()).beforeNew())).code, code, name);
    }
    const dir = mkdtempSync(join(tmpdir(), 'purchase-gates-uninit-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const keystorePath = join(dir, 'wallet');
    writeFileSync(keystorePath, '{}');
    assert.equal((await rejected(gatesOver(createPurchaseJournal({ keystorePath })).beforeNew())).code, 'purchase_journal_unreadable');
  });
});

test('storage and two fees together may reach the limit and may not pass it', async t => {
  const world = await createWorld(t);
  await world.open();
  const gates = gatesOver(world.journal, { service: world.service }), { state, chain } = world.native;
  const most = (BigInt(PAID_WRITE_FEE_CEILING_OS) - BigInt(CREATE_STORAGE_RESERVE_OS)) / 2n;
  assert.equal(2n * most + BigInt(CREATE_STORAGE_RESERVE_OS), BigInt(PAID_WRITE_FEE_CEILING_OS), 'the edge is exact');
  for (const fee of [0n, 1_000_000n, most]) { state.fee = fee; await gates.cost(); }
  for (const fee of [most + 1n, 10n ** 30n]) {
    state.fee = fee;
    const error = await rejected(gates.cost());
    assert.ok(error instanceof OperationError);
    assert.equal(error.code, 'purchase_charge_cap');
  }
  for (const fee of [undefined, null, '1', 1, -1n]) { state.fee = fee; assert.equal((await rejected(gates.cost())).code, 'payment_network_fee_invalid'); }
  const failure = Object.assign(Error('fee read'), { code: 'fee_read_failed' });
  chain.getTransactionFees = async () => { throw failure; };
  assert.equal(await rejected(gates.cost()), failure);
  assert.equal((await rejected(gatesOver(world.journal).cost())).code, 'payment_fee_service_invalid');
});

test('a purchase without an Agreement is refused and no caller can ask for one', async t => {
  const world = await createWorld(t);
  await world.open();
  const gates = gatesOver(world.journal, { service: world.service }), asked = key => ({ accountId: world.accountId, listingId: `report-${key}`, version: 1, seller: world.seller.party.claim, idempotencyKey: key });
  const result = await gates.prepare(asked('new'));
  assert.deepEqual(Object.keys(result).sort(), ['approvalUrl', 'created', 'operation', 'verification']);
  assert.equal(result.created, true);
  assert.equal(client.isOfflineWalletAgreement(result.operation), true);
  assert.deepEqual(world.readers.operation(result.operation.id).terms, result.operation.terms);
  assert.equal(gates.agreement(result.operation), undefined);

  // A purchase saved without the mode, by the client's own writer. The same request finds it again.
  const terms = { ...result.operation.terms, protocol: undefined }, { idempotencyKey, accountId, ...coordinates } = asked('old');
  const { operation: old } = world.ops().createIdempotent({ accountId, kind: 'purchase', idempotencyKey, status: 'agreement_pending', terms, termsHash: 'a'.repeat(64),
    request: { ...coordinates, wallet: world.wallet.address, protocol: MODE }, expiresAt: result.operation.expiresAt });
  assert.equal((await prepare(world, 'old')).id, old.id, 'the client itself gives the saved purchase back');
  for (const refusal of [thrown(() => gates.agreement(old)), await rejected(gates.prepare(asked('old'))), ...[undefined, null, {}].map(operation => thrown(() => gates.agreement(operation)))]) {
    assert.ok(refusal instanceof OperationError);
    assert.equal(refusal.code, 'agreement_mode_required');
  }

  const calls = [], counting = gatesOver(world.journal, { service: { async prepare(input) { calls.push(input); return result; } } });
  for (const protocol of [MODE, undefined, null, 'other']) assert.equal((await rejected(counting.prepare({ ...asked('new'), protocol }))).code, 'buyer_operation_refused');
  assert.deepEqual(calls, []);
  assert.equal(await counting.prepare({ ...asked('new'), walletAddress: 'other' }), result);
  assert.deepEqual(calls, [{ ...asked('new'), protocol: MODE }]);
  assert.equal((await rejected(gates.prepare({ ...asked('new'), version: 2 }))).code, 'idempotency_conflict');
  const failure = Error('refused by the client');
  assert.equal(await rejected(gatesOver(world.journal, { service: { async prepare() { throw failure; } } }).prepare(asked('new'))), failure);

  const root = new URL('../../src/', import.meta.url), callers = readdirSync(root).filter(name => name.endsWith('.mjs')).sort().flatMap(name =>
    [...readFileSync(new URL(name, root), 'utf8').matchAll(/([\w)\]]+)\s*\??\.\s*prepare\s*\(/g)].map(([, on]) => `${name}: ${on}`).filter(call => !call.endsWith(': db')));
  assert.deepEqual(callers, ['buyer-adapter.mjs: page', 'buyer-adapter.mjs: gates', 'composition-close.mjs: page', 'page.mjs: this', 'purchase-gates.mjs: service', 'runtime.mjs: page', 'server.mjs: page']);
});

test('the address check gets the saved payee and its refusal is passed on unchanged', async t => {
  const { journal } = await openJournal(t), service = { prepare: unused('prepare') }, payee = '0x' + 'b'.repeat(64), seen = [];
  const operation = { payee: 'other', terms: { payee: 'other', seller: { payee, claim: 'other' } } };
  const over = answer => createPurchaseGates({ service, journal, assertPayeeAllowed(...args) { seen.push(args); return answer(); } });
  assert.equal(over(() => {}).payee(operation), undefined);
  for (const code of ['purchase_payee_not_allowed', 'purchase_allowlist_invalid']) {
    const failure = Object.assign(Error(code), { code });
    assert.equal(thrown(() => over(() => { throw failure; }).payee(operation)), failure);
  }
  // A port that answers instead of refusing has not checked the address.
  for (const answer of [false, true, null, Promise.resolve()]) assert.equal(thrown(() => over(() => answer).payee(operation)).code, 'purchase_payee_not_allowed');
  assert.deepEqual(seen, Array(7).fill([payee]));

  const whole = { service, journal, assertPayeeAllowed() {} };
  assert.ok(Object.isFrozen(createPurchaseGates(whole)));
  for (const change of [{ service: undefined }, { service: {} }, { journal: undefined }, { journal: { read() {} } }, { journal: { withLock() {} } },
    { assertPayeeAllowed: undefined }, { assertPayeeAllowed: true }]) {
    const error = thrown(() => createPurchaseGates({ ...whole, ...change }));
    assert.ok(error instanceof OperationError);
    assert.equal(error.code, 'buyer_operation_refused');
  }
  assert.equal(thrown(() => createPurchaseGates()).code, 'buyer_operation_refused');
});

test('a purchase needs an HTTPS node address and a set daily limit', t => {
  const requests = t.mock.method(globalThis, 'fetch', unused('fetch')), mismatch = 'rpc_endpoint_mismatch', plain = 'purchase_https_required';
  for (const network of ['testnet', 'mainnet', undefined]) {
    const check = rpcUrl => assertPurchaseRpcEndpoint(rpcUrl, { network });
    for (const [given, root] of [['https://node.example.com', 'https://node.example.com/'], ['https://node.example.com/', 'https://node.example.com/'], ['https://node.example.com:8443', 'https://node.example.com:8443/']]) assert.equal(check(given), root);
    const refused = { 'http://node.example.com': plain, 'http://node.example.com/': plain, 'http://127.0.0.1:53550': plain, 'http://node.example.com/rpc': mismatch,
      'https://node.example.com/rpc': mismatch, 'https://node.example.com//': mismatch, 'https://node.example.com?a=1': mismatch, 'https://node.example.com/?': mismatch,
      'https://node.example.com/#': mismatch, 'https://user:secret@node.example.com': mismatch, 'https://node.example.com:443': mismatch, 'HTTPS://node.example.com': mismatch,
      ' https://node.example.com': mismatch, 'https://node.example.com\n': mismatch, 'node.example.com': mismatch, 'https://': mismatch, 'file:///etc': mismatch, null: mismatch, '': mismatch };
    for (const [given, code] of Object.entries(refused)) {
      const { code: found, message, cause } = thrown(() => check(given));
      assert.deepEqual([found, message, cause], [code, code, undefined], given);
    }
    for (const given of [undefined, null, 7, new URL('https://node.example.com'), ['https://node.example.com']]) assert.equal(thrown(() => check(given)).code, mismatch);
    // The client's own rule refuses these two, and its error stays the cause.
    for (const given of ['wss://node.example.com', 'ftp://node.example.com/']) {
      const { code, message, cause } = thrown(() => check(given));
      assert.deepEqual([code, message, cause.code], [mismatch, mismatch, 'rpc_endpoint_invalid'], given);
    }
  }
  assert.equal(thrown(() => assertPurchaseRpcEndpoint()).code, mismatch);
  assert.equal(requests.mock.callCount(), 0);

  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'gates-daily-')));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const keystorePath = join(stateDir, 'buyer.keystore');
  writeFileSync(keystorePath, JSON.stringify({ version: 1 }));
  writeFileSync(join(stateDir, 'limits.json'), JSON.stringify({ version: 1, dailyCapOs: String(10n ** 30n), setAt: '2023-11-14T22:13:20.000Z' }) + '\n');
  const limits = more => ({ stateDir, keystorePath, dailyCapOs: 10n ** 9n, ...more });
  const now = () => new Date(1_700_000_000_000);
  for (const dailyCapOs of [1n, 10n ** 30n]) assert.equal(assertDailyLimit(limits({ dailyCapOs }), now), undefined);
  const refuses = (input, code) => { const error = thrown(() => assertDailyLimit(input, now)); assert.deepEqual([error.code, error.message], [code, code]); };
  refuses(limits({ dailyCapOs: 0n }), 'purchase_budget_cap_exceeded');
  for (const dailyCapOs of [undefined, null, -1n, 0, 1000000000, '1000000000', NaN]) refuses(limits({ dailyCapOs, keystorePath: undefined }), 'purchase_limit_invalid');
  for (const wrong of [undefined, null, '', 7, new URL('file:///keystore')]) refuses(limits({ keystorePath: wrong }), 'keystore_path_required');
  for (const badState of [undefined, null, '', 'state', './state']) refuses(limits({ stateDir: badState }), 'purchase_limit_invalid');
  refuses(undefined, 'purchase_limit_invalid');
});

test("the client's own address rule gets the origin and the network, and its refusal for that network stays the cause", async t => {
  // The installed client takes an HTTPS origin under any network name, so a rule that looks at the name stands in for it here.
  const rule = `export const seen = [];
    export function assertNodeRpcEndpoint(input) {
      seen.push(input);
      if (!['testnet', 'mainnet'].includes(input.network)) throw Object.assign(Error('rpc_endpoint_invalid'), {code: 'rpc_endpoint_invalid'});
      return input.rpcUrl;
    }`, url = `data:text/javascript,${encodeURIComponent(rule)}`;
  const hook = registerHooks({ resolve: (specifier, context, next) => context.parentURL?.endsWith('/rpc-binding.mjs?rule') && specifier === '@kynesyslabs/dacs-client/rpc-endpoint'
    ? { url, shortCircuit: true } : next(specifier, context) });
  t.after(() => hook.deregister());
  const [{ assertPurchaseRpcEndpoint: check, assertApprovedRpcEndpoint: checkRead }, { seen }] = await Promise.all([import('../../src/rpc-binding.mjs?rule'), import(url)]), root = 'https://node.example.com/';
  for (const network of ['testnet', 'mainnet']) assert.equal(check('https://node.example.com', { network }), root);
  for (const network of ['demos-testnet', '', undefined]) {
    const { code, message, cause } = thrown(() => check(root, { network }));
    assert.deepEqual([code, message, cause.code], ['rpc_endpoint_mismatch', 'rpc_endpoint_mismatch', 'rpc_endpoint_invalid'], String(network));
  }
  assert.deepEqual(seen, ['testnet', 'mainnet', 'demos-testnet', '', undefined].map(network => ({ rpcUrl: root, network })));
  assert.equal(checkRead('https://node.example.com', { network: 'testnet', chainIdentity: 'a'.repeat(64) }), root);
  assert.deepEqual(seen.at(-1), { rpcUrl: root, network: 'testnet', chainIdentity: 'a'.repeat(64) });
});

test('the address check reads no file, clock or setting and the limit check reads no env, clock or network on early refusals', async () => {
  const child = `
    import fs from 'node:fs';
    import {syncBuiltinESMExports} from 'node:module';
    const {assertPurchaseRpcEndpoint, assertApprovedRpcEndpoint} = await import(process.env.RPC_BINDING), {assertDailyLimit} = await import(process.env.DAILY_LIMIT);
    const touched = [], watch = (owner, label) => { for (const name of Object.keys(owner)) if (typeof owner[name] === 'function' && !/^[A-Z_]/.test(name)) owner[name] = () => { touched.push(label + name); }; };
    const write = process.stdout.write.bind(process.stdout);
    watch(fs, 'fs.'); watch(fs.promises, 'fs.promises.'); syncBuiltinESMExports();
    Date.now = () => { touched.push('Date.now'); };
    process.env = new Proxy({}, {get(_, name) { touched.push('env ' + String(name)); }, has() { touched.push('env'); return false; }});
    globalThis.fetch = () => { touched.push('fetch'); };
    for (const url of ['https://node.example.com', 'http://node.example.com', 'wss://node.example.com', '']) {
      try { assertPurchaseRpcEndpoint(url, {network: 'testnet'}); } catch {}
      try { assertApprovedRpcEndpoint(url, {network: 'testnet'}); } catch {}
    }
    for (const bad of [{stateDir: 'relative', keystorePath: '/none', dailyCapOs: 1n}, {stateDir: '/none', keystorePath: '', dailyCapOs: 1n}, {stateDir: '/none', keystorePath: '/none', dailyCapOs: undefined}]) {
      try { assertDailyLimit(bad, () => new Date(0)); } catch {}
    }
    write(JSON.stringify(touched));`;
  const at = name => new URL(`../../src/${name}`, import.meta.url).href;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '--eval', child], { env: { ...process.env, RPC_BINDING: at('rpc-binding.mjs'), DAILY_LIMIT: at('daily-limit.mjs') }, timeout: 60_000 });
  assert.deepEqual(JSON.parse(stdout), []);
});

test('the reading path needs nothing that Node 20.19 lacks', async () => {
  const child = `
    delete Promise.withResolvers;
    delete URL.parse;
    const load = name => import(new URL(name, process.env.SOURCE)), out = {}, code = error => error.causeCode ?? error.code ?? error.message;
    const attempt = async (name, read) => { try { out[name] = await read(); } catch (error) { out[name] = code(error); } };
    const {createTestnetAdmission, createTestnetReader, DEC16_TESTNET} = await load('admission.mjs');
    const {createChainReader} = await load('chain-reader.mjs'), {createDirectoryClient, fetchDirectoryJson, parseDirectoryOrigin} = await load('directory.mjs');
    const rpcUrl = 'https://node.example.com/', origin = 'https://directory.example.com', answer = (url, body, status = 200) => Object.defineProperty(Response.json(body, {status}), 'url', {value: url});
    const chain = hash => async (url, init) => {
      const {message} = JSON.parse(init.body).params[0];
      return answer(url, message === 'getAddressNonce' ? {result: 200, response: 7}
        : {result: 200, response: {id: 1, number: 0, hash, status: 'confirmed', content: {}}, require_reply: false, extra: ''});
    };
    const good = createTestnetAdmission({rpcUrl, fetchImpl: chain(DEC16_TESTNET.chainIdentity)}), silent = () => new Promise(() => {});
    await attempt('admission', () => good.admit());
    // Two at once take turns.
    await attempt('turns', async () => (await Promise.all([good.admit(), good.admit()])).join());
    await attempt('admission refused', () => createTestnetAdmission({rpcUrl, fetchImpl: chain('0'.repeat(64))}).admit());
    await attempt('block timeout', () => createTestnetReader({rpcUrl, fetchImpl: silent, timeoutMs: 20}).getBlockByNumber(1, {cache: 'no-store', redirect: 'error'}));
    const reads = fetchImpl => createChainReader({admission: good, rpcUrl, fetchImpl, timeoutMs: 20}).addressInfo('0x' + 'a'.repeat(64));
    await attempt('chain', async () => (await reads(chain())).nonce);
    await attempt('chain timeout', () => reads(silent));
    const json = (url, from = origin) => fetchDirectoryJson(url, {origin, fetchImpl: async () => answer(from + '/list', {rows: 1}), timeoutMs: 1000, maxBytes: 1000});
    await attempt('directory', async () => (await json(origin + '/list')).rows);
    await attempt('directory address', () => json('no address'));
    await attempt('directory other answer', () => json(origin + '/list', 'https://other.example.com'));
    await attempt('origin', () => parseDirectoryOrigin(origin));
    for (const wrong of ['no address', 'http://directory.example.com', origin + '/', 7]) await attempt('origin ' + wrong, () => parseDirectoryOrigin(wrong));
    await attempt('client', () => typeof createDirectoryClient({origin, fetchImpl: silent}));
    process.stdout.write(JSON.stringify(out));`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '--eval', child], { env: { ...process.env, SOURCE: new URL('../../src/', import.meta.url).href }, timeout: 60_000 });
  const invalid = 'directory_origin_invalid', other = 'directory_origin_mismatch';
  assert.deepEqual(JSON.parse(stdout), { admission: true, turns: 'true,true', 'admission refused': 'identity_mismatch', 'block timeout': 'rpc_timeout', chain: 7,
    'chain timeout': 'chain_rpc_timeout', directory: 1, 'directory address': other, 'directory other answer': other, origin: 'https://directory.example.com',
    'origin no address': invalid, 'origin http://directory.example.com': invalid, 'origin https://directory.example.com/': invalid, 'origin 7': invalid, client: 'object' });
});

test('the seller entry gives exactly the two seller functions of the SDK', () => {
  assert.deepEqual(Object.keys(sellerClient), ['createPublicSellerClient', 'createSourceDemoSellerTransport']);
  for (const [name, member] of Object.entries(sellerClient)) assert.ok(typeof member === 'function' && member === client[name], name);
});
