// Every row runs in a child process that loads the activation hook and the key probe before anything else, so it
// uses the real stop checks and counts real key calls. The parent lists one test per row and reports the child's answer.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import * as fs from 'node:fs';
import http from 'node:http';
import {basename, join} from 'node:path';
import {after, before, describe, test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {canonicalize, sha256Hex} from '@kynesyslabs/dacs';
import {PAID_WRITE_FEE_CEILING_OS, paymentFeeCeilingOs} from '@kynesyslabs/dacs-client';
import {addBinding, addIntent, keptRequest, previewBehind, replaceReapprovalRound} from '../../src/approval-records.mjs';
import {createPurchaseJournal, PURCHASE_JOURNAL_MAX_BYTES} from '../../src/journal.mjs';
import {anchorCreateCard, consumeApprovedSelection, createPageApproval, paymentWriteCard, renewedApprovalCard} from '../../src/page.mjs';
import {disableUsedStorages} from '../helpers/async-storages.mjs';
import {approvalsOf, completed, filesOf, fillTo, finish, idOf} from './approval-archive-child.mjs';
import {
  BUYER_ADDRESS, claimedAs, CREATE_COST, createWorld, DEM, everyPaid, makePurchase, MESSAGE_KINDS, MIDNIGHT, MINUTE, newPurchaseId, NOW, PAID_KINDS, paidStep,
  rebuildSaved, refuses, sendsOnce, serveRows, signedCreate, START_KINDS, startRows, stopsAt,
} from './signer-world.mjs';

const PHASES = ['sign', 'confirmTx', 'broadcastTx'];
/** A step deadline after every approval and the day's end, so that a row about one of those still meets it first. */
const LATE = NOW + 30 * MINUTE;
const OTHER_CLAIM = 'did:demos:agent:' + '7'.repeat(64), OTHER_PAYEE = '0x' + '7'.repeat(64);
const BAD_MATERIAL = 'approval_material_invalid', SPENT = 'approval_write_spent', UNKNOWN = 'approval_write_unknown';
const UNCOVERED = 'purchase_reservation_invalid', CONFLICT = 'purchase_journal_conflict', SIMULATED = 'network_identity_mismatch';
const approvalOf = kind => kind === 'approval-proof' ? 2 : 1;

const rows = {'testnet-tp1': [], held: []};
const row = (title, run, activation = 'testnet-tp1') => rows[activation].push({title, run});

/** Set one member by its dotted path. */
function put(target, path, value) {
  const keys = path.split('.'), last = keys.pop();
  keys.reduce((parent, key) => parent[key], target)[last] = value;
}
/** Prepare a purchase, open one step for it and run `work` there. */
const inStep = (w, approval, work, {purchase = makePurchase(), prepare, ...step} = {}) => w.journal.withLock(async owner => {
  await w.prepare(owner, purchase, prepare);
  return w.step(owner, purchase, approval, handle => work({owner, purchase, handle}), step);
});
/** Run `work` once for every message kind, each on a new purchase in its own step, for Start and for Pay. */
async function everyKind(w, work, options = () => ({})) {
  for (const kind of MESSAGE_KINDS) {
    await inStep(w, approvalOf(kind), async scope => {
      const input = await w.input(scope.purchase, kind);
      await work({...scope, kind, input, sign: () => w.sign(scope.owner, input)});
    }, options(kind));
    w.reset();
  }
}
/**
 * Change the saved purchase, the offered material or both, and require a refusal. `true` sets `path` to `value` and
 * rebuilds every dependent hash. A function makes its own change and nothing is rebuilt.
 */
async function refusesAltered(w, {owner, purchase}, kind, {saved, material, path, value}) {
  const alter = change => {
    const operation = structuredClone(purchase.operation);
    if (change === true) { put(operation, path, value); rebuildSaved(operation); } else change?.(operation);
    return operation;
  };
  const input = await w.input({...purchase, operation: alter(material)}, kind);
  w.operations.set(purchase.id, alter(saved));
  await refuses(w, BAD_MATERIAL, () => w.guard.expect(owner, input));
  w.operations.set(purchase.id, purchase.operation);
}
/** Commit an unrelated approval, as another writer under the same owner would. */
const writeElsewhere = (w, owner) => {
  const {id, approval1} = makePurchase();
  return w.journal.updateApprovals(owner, section => addBinding(section, {purchaseId: id, approval: 1, binding: approval1}));
};
/** node:fs whose next journal write fails once, at the sync of the new file or of its directory. `onSync` runs during every write. */
function failingFs() {
  const paths = new Map(), state = {armed: null, created: 0, onSync: null};
  return {state, fsImpl: {...fs,
    openSync(path, ...rest) {
      const fd = fs.openSync(path, ...rest);
      if (path.endsWith('.tmp')) state.created++;
      paths.set(fd, path.endsWith('.tmp') ? 'file' : 'directory');
      return fd;
    },
    fsyncSync(fd) {
      state.onSync?.();
      if (state.armed !== paths.get(fd)) return fs.fsyncSync(fd);
      state.armed = null;
      throw Object.assign(new Error('EIO'), {code: 'EIO'});
    }}};
}
const SYNC_FAULTS = {file: 'EIO', directory: 'purchase_journal_commit_uncertain'};

row('Start records approval before reserving funds', async t => {
  const w = await createWorld(t), purchase = w.add(makePurchase()), {id} = purchase;
  await w.journal.withLock(async owner => {
    const {revision} = await w.guard.recordApproval1(owner, purchase.approval1);
    assert.equal(revision, w.journal.liveView().revision);
    assert.equal(w.section(owner).approvals[id][1].binding, canonicalize(purchase.approval1));
    assert.equal(w.ledger.spentToday(), 0n);
    assert.throws(() => w.lane.registerStep(owner, {purchaseId: id, operationId: id, stages: ['anchor']}), {code: UNCOVERED});
    await w.step(owner, purchase, 1, async () => {
      const input = await w.input(purchase, 'delegation');
      await refuses(w, UNCOVERED, () => w.sign(owner, input));
    }, {stages: []});
  });
});

row('Approval 1 authorizes exactly one session begin, one delegation, one identity presentation and one Agreement signature, each rebuilt from its material', async t => {
  const w = await createWorld(t);
  await inStep(w, 1, async ({owner, purchase}) => {
    const start = w.effects();
    for (const kind of START_KINDS) await w.sign(owner, await w.input(purchase, kind));
    const end = w.effects();
    assert.deepEqual({...end, journal: null}, {...start, journal: null, grants: 4, artifactSignatures: start.artifactSignatures + 4});
    assert.deepEqual(w.intents(owner, purchase), START_KINDS.map(kind => '1:' + kind));
  });
});

row('a delegation under the old dacs-chatgpt-plugin domain is refused with zero key signatures', async t => {
  const w = await createWorld(t);
  await inStep(w, 1, async ({owner, purchase}) => {
    const input = await w.input(purchase, 'delegation');
    input.walletRequest.message = 'dacs-chatgpt-plugin:v1:delegation:' + canonicalize(input.material.payload);
    await refuses(w, BAD_MATERIAL, () => w.guard.expect(owner, input));
  });
});

row('an identity presentation whose bundle names another presenter or claim, or whose seller challenge is unauthenticated or names another job, is refused', async t => {
  const w = await createWorld(t), at = path => 'state.protocol.' + path;
  await inStep(w, 1, async scope => {
    const refused = change => refusesAltered(w, scope, 'identity-presentation', change);
    for (const [path, value] of [['challenge.sessionNonce', 'b'.repeat(64)], ['challenge.expiresAt', NOW + 21 * MINUTE], ['identity.bundle.presentedAt', NOW + 1]])
      for (const side of ['saved', 'material']) await refused({[side]: true, path: at(path), value});
    for (const [path, value] of [['jobId', '01K7FZ8Q9W3V5T2R1N0M8K6J4J'], ['seller', OTHER_CLAIM], ['wallet', OTHER_PAYEE], ['buyer', OTHER_CLAIM],
      ['listingPin.version', 2]]) await refused({saved: true, material: true, path: at('challengeScope.' + path), value});
    await refused({saved: true, material: true, path: at('challenge.expiresAt'), value: NOW});
    // The saved purchase and the request hold the same wrong message here, so only the rebuilt one can tell.
    const {id, operation} = scope.purchase, input = await w.input(scope.purchase, 'identity-presentation'), forged = structuredClone(operation);
    const message = forged.state.protocol.identity.message = 'dacs-bundle-presentation:v1:' + 'a'.repeat(64);
    w.operations.set(id, forged);
    await refuses(w, BAD_MATERIAL, () => w.guard.expect(scope.owner, {...input, walletRequest: {...input.walletRequest, message}}));
    w.operations.set(id, operation);
    input.material.bundleSession.presentedAt++;
    await refuses(w, BAD_MATERIAL, () => w.guard.expect(scope.owner, input));
    for (const change of [operation => { delete operation.state.protocol.identity; }, operation => { delete operation.state; }]) await refused({saved: change});
  });
});

row("an Agreement whose plan's price, payee, Listing pin, rail, deadline or parties differ from Approval 1 is refused", async t => {
  const w = await createWorld(t);
  await inStep(w, 1, async scope => {
    for (const [path, value] of [['terms.price.amount', '2'], ['terms.payoutBindings.0.payeeAddress', OTHER_PAYEE], ['terms.deadline', NOW + 61 * MINUTE],
      ['listingRef.version', 2], ['parties.1.primaryClaim', OTHER_CLAIM], ['jobId', '01K7FZ8Q9W3V5T2R1N0M8K6J4J']])
      await refusesAltered(w, scope, 'agreement-signature', {saved: true, material: true, path: 'state.protocol.planned.plan.draft.' + path, value});
    await refusesAltered(w, scope, 'agreement-signature', {material: true, path: 'state.protocol.planned.plan.draft.generatedAt', value: NOW + 1});
  });
  // The SDK plans one rail only, so the approval is the side that names another. A party must match every approved member.
  const [buyer, seller] = makePurchase().approval1.agreement.parties;
  for (const {scope, ...change} of [{rail: 'demos-native:OTHER'}, {parties: [buyer, seller, seller]}, {parties: [seller, buyer]}, {parties: [buyer, {role: 'seller'}]},
    {parties: [buyer, {...seller, bundleHash: 'a'.repeat(64)}]}, {scope: {buyer: OTHER_CLAIM}}]) {
    const purchase = makePurchase();
    Object.assign(purchase.approval1, scope);
    Object.assign(purchase.approval1.agreement, change);
    await inStep(w, 1, async ({owner}) => {
      const input = await w.input(purchase, 'agreement-signature');
      await refuses(w, BAD_MATERIAL, () => w.sign(owner, input));
    }, {purchase, prepare: {approvals: [1]}});
  }
});

row('a valid-domain hash with missing material, or material that does not rebuild the exact bytes, refuses approval_material_invalid with zero key signatures', async t => {
  const w = await createWorld(t);
  await everyKind(w, async ({owner, purchase, input, sign}) => {
    const {walletRequest, material} = input;
    await refuses(w, BAD_MATERIAL, () => w.request(walletRequest.message));
    const otherConnections = Object.keys(material.bindingDigests ?? {}).filter(name => name !== 'profile')
      .map(name => ({material: {...material, bindingDigests: {...material.bindingDigests, [name]: 'a'.repeat(64)}}}));
    for (const change of [{material: {}}, {material: {...material, note: 'extra'}}, {walletRequest: {...walletRequest, message: walletRequest.message + ' '}},
      {walletRequest: {...walletRequest, address: OTHER_PAYEE}}, {walletRequest: {...walletRequest, note: 'extra'}}, ...otherConnections])
      await refuses(w, BAD_MATERIAL, () => w.guard.expect(owner, {...input, ...change}));
    await refuses(w, UNKNOWN, () => w.guard.expect(owner, {...input, note: 'extra'}));
    await refuses(w, 'approval_binding_invalid', () => w.guard.expect(owner, {...input, purchaseId: newPurchaseId()}));
    // One request is expected and another is made. The refusal is remembered for the host.
    await w.guard.expect(owner, input);
    await refuses(w, BAD_MATERIAL, () => w.request('buyer-text: other'));
    assert.deepEqual(w.guard.lastRefusal(purchase.id), {code: BAD_MATERIAL, at: NOW});
    await sign();
  });
  assert.equal(w.guard.lastRefusal(newPurchaseId()), null);
});

row('buffers the caller changes during the fence await are not signed: the signer signs its own bounded copy', async t => {
  const w = await createWorld(t);
  await everyKind(w, async ({owner, purchase, kind, input}) => {
    const original = structuredClone(input), scramble = value => {
      for (const [key, member] of Object.entries(value)) member && typeof member === 'object' ? scramble(member) : value[key] = 'changed';
    };
    const expected = w.guard.expect(owner, input);
    scramble(input);
    await expected;
    const request = {...original.walletRequest}, start = w.artifacts();
    w.onFence = () => scramble(request);
    assert.equal(await w.guard.approve(request), true);
    w.onFence = null;
    if (kind !== 'approval-proof') await w.request(original.walletRequest.message);
    assert.equal(w.artifacts() - start, kind === 'approval-proof' ? 0 : 1);
    const {request: kept} = w.section(owner).useIntents[purchase.id][`${original.approval}:${kind}`];
    assert.deepEqual(JSON.parse(kept), original.walletRequest);
    const long = {...original, walletRequest: {...original.walletRequest, message: 'x'.repeat(65_536)}};
    if (kind !== 'approval-proof') await refuses(w, BAD_MATERIAL, () => w.guard.expect(owner, long));
  });
});

row('identical message bytes from identical material re-sign to the same signature, for every message kind except the approval proof; different bytes for a used artifact slot refuse approval_write_spent', async t => {
  const w = await createWorld(t);
  await everyKind(w, async ({owner, kind, input, sign}) => {
    const signature = await sign(), saved = w.effects().journal;
    if (kind !== 'approval-proof') assert.equal(await sign(), signature);
    assert.equal(w.effects().journal, saved);
    const {walletRequest} = input;
    await refuses(w, SPENT, () => w.sign(owner, {...input, walletRequest: {...walletRequest, message: walletRequest.message + ' '}}));
    if (kind !== 'approval-proof') await w.guard.expect(owner, input);
    await refuses(w, SPENT, () => w.request('buyer-text: other'));
  });
});

row('an unknown kind or raw bytes refuse approval_write_unknown, with no generic signing', async t => {
  const w = await createWorld(t);
  await everyKind(w, async ({owner, kind, input}) => {
    const others = ['transfer', '__proto__', undefined, 'anchor-create', 'payment', approvalOf(kind) === 1 ? 'approval-proof' : 'session-begin'];
    for (const other of others) await refuses(w, UNKNOWN, () => w.sign(owner, {...input, kind: other}));
    await w.guard.expect(owner, input);
    const {message} = input.walletRequest;
    for (const change of [{method: 'signBytes'}, {method: 'sendTransaction'}, {method: undefined}, {message: Buffer.from(message)}, {message: undefined}])
      await refuses(w, UNKNOWN, () => w.approve({...input.walletRequest, ...change}));
    for (const request of [undefined, null, message]) await refuses(w, UNKNOWN, () => w.approve(request));
  });
  assert.deepEqual(Object.keys(w.guard).filter(name => /sign/i.test(name)), []);
});

row('an approval whose expiresAt is missing, NaN, a string, negative or unsafe refuses; a request at expiresAt − 1 ms signs and one at expiresAt refuses approval_expired with zero key signatures', async t => {
  const w = await createWorld(t);
  await w.journal.withLock(async owner => {
    const good = makePurchase();
    await w.guard.recordApproval1(owner, good.approval1);
    for (const expiresAt of [undefined, NaN, String(NOW + 1000), -1, 2 ** 53]) {
      for (const [record, binding] of [[w.guard.recordApproval1, makePurchase().approval1], [w.guard.recordApproval2, good.approval2]])
        await refuses(w, 'approval_binding_invalid', () => record(owner, {...binding, expiresAt}));
    }
    await refuses(w, 'approval_expired', () => w.guard.recordApproval1(owner, makePurchase({expiresAt: NOW}).approval1));
  });
  await everyKind(w, async ({purchase, sign, kind}) => {
    const margin = approvalOf(kind) === 2 ? 1001 : 1;
    w.now = purchase.approval1.expiresAt - margin;
    w.elapsed = MINUTE - margin;
    await sign();
  }, () => ({purchase: makePurchase({expiresAt: NOW + MINUTE}), deadlineAt: LATE}));
  await everyKind(w, async ({purchase, sign}) => {
    w.now = purchase.approval1.expiresAt;
    await refuses(w, 'approval_expired', sign);
  }, () => ({purchase: makePurchase({expiresAt: NOW + MINUTE}), deadlineAt: LATE}));
});

row('approval expiry crossed during the use-intent write, an approval write or the reservation save signs nothing and refuses approval_expired, and a write that does not read back at its own revision is refused', async t => {
  const {state, fsImpl} = failingFs(), w = await createWorld(t, {fsImpl}), expiresAt = NOW + MINUTE, cross = () => { w.now = expiresAt; };
  await everyKind(w, async ({owner, sign}) => {
    w.onUpdate = () => writeElsewhere(w, owner);
    await refuses(w, CONFLICT, sign, {journal: false});
  });
  await everyKind(w, async ({sign}) => {
    w.onUpdate = cross;
    await refuses(w, 'approval_expired', sign, {journal: false});
  }, () => ({purchase: makePurchase({expiresAt}), deadlineAt: LATE}));
  await w.journal.withLock(async owner => {
    const purchase = w.add(makePurchase({expiresAt}));
    for (const record of [() => w.guard.recordApproval1(owner, purchase.approval1), () => w.guard.recordApproval2(owner, purchase.approval2)]) {
      w.onUpdate = () => writeElsewhere(w, owner);
      await refuses(w, CONFLICT, record, {journal: false});
      w.onUpdate = cross;
      await refuses(w, 'approval_expired', record, {journal: false});
      w.reset();
    }
    await w.prepare(owner, purchase);
    cross();
    for (const approval of [1, 2]) await refuses(w, 'approval_expired', () => w.step(owner, purchase, approval, assert.fail));
  });
  w.reset();
  // The approval is still valid when the reservation starts and expires while its journal save runs, inside an open step.
  for (const kind of MESSAGE_KINDS) await w.journal.withLock(async owner => {
    const purchase = makePurchase({expiresAt}), approval = approvalOf(kind), input = await w.input(purchase, kind);
    await w.prepare(owner, purchase, {reserve: false});
    await w.step(owner, purchase, approval, async () => {
      let saves = 0;
      state.onSync = () => { if (saves++ === 0) { assert.ok(w.now < expiresAt); cross(); } };
      await w.prepare(owner, purchase, {approvals: []});
      state.onSync = null;
      assert.ok(saves > 0, 'the reservation was saved');
      await refuses(w, 'approval_expired', () => w.sign(owner, input));
    }, {stages: [], deadlineAt: LATE});
    await refuses(w, 'approval_expired', () => w.step(owner, purchase, approval, assert.fail));
    assert.deepEqual(w.intents(owner, purchase), []);
    w.reset();
  });
});

row('approval expiry crossed while the binder is awaited signs no message', async t => {
  const w = await createWorld(t);
  await everyKind(w, async ({sign}) => {
    w.onFence = () => { w.now = NOW + 6; };
    await refuses(w, 'approval_expired', sign);
  }, () => ({purchase: makePurchase({expiresAt: NOW + 5}), deadlineAt: NOW + 1000}));
});

row('the monotonic clock passing the pass deadline during the use-intent write signs no message', async t => {
  const w = await createWorld(t);
  await everyKind(w, async ({sign}) => {
    w.onUpdate = () => { w.elapsed = 1000; };
    await refuses(w, 'unavailable', sign, {journal: false});
  }, () => ({deadlineAt: NOW + 1000}));
});

row("the binder fence runs inside the request's remaining deadline, and a fence answer after it signs no message and leaves the slot unused", async t => {
  const w = await createWorld(t), step = () => ({deadlineAt: NOW + 10_000});
  await everyKind(w, async ({owner, purchase, sign}) => {
    const reached = new Promise(resolve => { w.onFence = () => { resolve(); return new Promise(() => {}); }; });
    Object.assign(w, {now: NOW + 9_995, elapsed: 9_995});
    await refuses(w, 'unavailable', sign);
    await reached;
    assert.deepEqual(w.intents(owner, purchase), []);
  }, step);
  await everyKind(w, async ({owner, purchase, input}) => {
    await w.guard.expect(owner, input);
    // The calendar follows as far as a correction may leave it behind, so only the counter ends the step.
    w.onFence = () => { Object.assign(w, {now: NOW + 5_000, elapsed: 10_000}); };
    await refuses(w, 'unavailable', () => w.request(input.walletRequest.message));
    assert.deepEqual(w.intents(owner, purchase), []);
  }, step);
  await everyKind(w, async ({sign}) => {
    w.trace.length = 0;
    await sign();
    assert.deepEqual(w.trace, ['bind', 'fence'], 'each use observes the network afresh, then checks that observation');
  }, step);
});

row('a connection that changes during the fence refuses tp1_local_binding_changed before the approval', async t => {
  const w = await createWorld(t);
  await everyKind(w, async ({sign}) => {
    const local = w.owner.currentLocal();
    for (const reader of [() => ({...local, connectionId: randomUUID()}), () => { throw new Error('closed'); }]) {
      w.onFence = () => { w.localReader = reader; };
      await refuses(w, 'tp1_local_binding_changed', sign);
      w.reset();
    }
  });
});

row('a fresh guard reads a message intent with retained without signing, and a missing, closed or corrupt message slot is refused', async t => {
  const w = await createWorld(t), done = [];
  await everyKind(w, async ({purchase, input, sign}) => { await sign(); done.push({purchase, input}); });
  await w.reopen();
  for (const {purchase, input: {purchaseId, approval, kind, walletRequest, material}} of done) {
    const slot = {purchaseId, approval, kind}, before = w.effects();
    const kept = await w.guard.retained(slot);
    assert.deepEqual({request: kept.request, material: kept.material}, {request: walletRequest, material});
    assert.ok(Object.isFrozen(kept) && Object.isFrozen(kept.request));
    assert.deepEqual(w.effects(), before);
    w.operations.set(purchaseId, {...purchase.operation, id: newPurchaseId()});
    await refuses(w, BAD_MATERIAL, () => w.guard.retained(slot));
    w.operations.set(purchaseId, purchase.operation);
    await refuses(w, 'approval_intent_missing', () => w.guard.retained({...slot, purchaseId: newPurchaseId()}));
    // A paid write that was never made is missing under its own approval and unknown under the other.
    for (const [paid, owning] of [['anchor-create', 1], ['payment', 2]])
      await refuses(w, approval === owning ? 'approval_intent_missing' : UNKNOWN, () => w.guard.retained({...slot, kind: paid}));
    w.onView = section => {
      const corrupt = structuredClone(section);
      corrupt.useIntents[purchaseId][`${approval}:${kind}`].requestHash = '0'.repeat(64);
      return corrupt;
    };
    await refuses(w, 'approval_intent_invalid', () => w.guard.retained(slot));
    w.reset();
    await w.journal.withLock(owner => w.guard.closeBinding(owner, {purchaseId, approval}));
    await refuses(w, 'approval_slot_closed', () => w.guard.retained(slot));
  }
});

const walletEntry = (id, change) => ({payment: 'approved', agreementAnchor: 'approved', termsHash: 'a'.repeat(64), state: 'reserved',
  reservation: id, payee: OTHER_PAYEE, amountOs: '1', feeCeilingOs: '1', ...change});

for (const held of ['agreementAnchor', 'payment']) row(`An older purchase stays readable after the approval guard is added, with its ${held} issued`, async t => {
  const w = await createWorld(t), finished = 'pur_FINISHED00000000', active = 'pur_ACTIVE0000000000';
  const older = createPurchaseJournal({keystorePath: w.keystorePath});
  await older.open();
  const saved = await older.update(document => {
    Object.assign(document, {active, store: {identity: 'a'.repeat(32)},
      entries: {[finished]: walletEntry(finished, {payment: 'done'}), [active]: walletEntry(active, {[held]: 'issued'})}});
  });
  assert.ok(!Object.hasOwn(saved, 'approvals'));
  await w.reopen();
  assert.deepEqual(await w.journal.read(), saved);
  for (const purchaseId of [finished, active]) {
    await refuses(w, 'approval_intent_missing', () => w.guard.retained({purchaseId, approval: 1, kind: 'delegation'}));
    await refuses(w, 'approval_intent_invalid', () => w.guard.retained({purchaseId: randomUUID(), approval: 1, kind: 'delegation'}));
    await refuses(w, 'purchase_lane_owner_required', () => w.guard.requireOpenApproval({purchaseId, approval: 1}));
    await w.journal.withLock(owner => refuses(w, 'approval_binding_missing', () => w.step(owner, {id: purchaseId}, 1, assert.fail, {stages: []})));
  }
  const signNew = () => inStep(w, 1, async ({owner, purchase}) => { await w.sign(owner, await w.input(purchase, 'delegation')); });
  // A payment that may be out keeps its room, so nothing new starts beside it.
  if (held === 'payment') await refuses(w, 'purchase_history_full', signNew);
  else await signNew();
  await w.reopen();
  const {active: holder, entries, store} = await w.journal.read();
  assert.deepEqual({holder, entries, store}, {holder: saved.active, entries: saved.entries, store: saved.store});
});

row("every message class refuses with zero key signatures when the purchase's current reservation does not cover the stage", async t => {
  const w = await createWorld(t);
  await everyKind(w, async ({handle, input, sign}) => {
    w.onFence = () => { w.now = MIDNIGHT; };
    await refuses(w, 'purchase_reservation_day_changed', async () => { try { await sign(); } finally { w.now = NOW; } });
    w.now = MIDNIGHT;
    await refuses(w, 'purchase_reservation_day_changed', sign);
    w.reset();
    await sign();
    handle.release();
    await refuses(w, UNCOVERED, () => w.request(input.walletRequest.message));
  }, () => ({deadlineAt: LATE}));
  await everyKind(w, ({sign}) => refuses(w, UNCOVERED, sign), () => ({stages: [], prepare: {reserve: false}}));
  for (const kind of START_KINDS) await inStep(w, 1, async ({owner, purchase}) => {
    const input = await w.input(purchase, kind);
    await refuses(w, 'purchase_reservation_unbound', () => w.sign(owner, input));
  }, {prepare: {bind: false}});
});

row('KILL created during the fence read refuses the message signature, because the stop check reruns after the await', async t => {
  const w = await createWorld(t);
  await everyKind(w, async ({sign}) => {
    w.onFence = w.stop;
    await refuses(w, 'writes_stopped', sign);
  });
});

row('a connection that is marked as simulated during the fence read refuses the message signature', async t => {
  const w = await createWorld(t);
  await everyKind(w, async ({sign}) => {
    w.onFence = () => { w.isMarked = true; };
    await refuses(w, SIMULATED, sign);
  });
});

/** Put another file at the path of the wallet lock, as a second process would after someone removed the first. */
const replaceLock = w => {
  const path = w.keystorePath + '.purchase-lock';
  fs.rmSync(path);
  fs.writeFileSync(path, '{"pid":1}');
};
row('a lock file that is replaced during the fence read refuses every message signature', async t => {
  for (const kind of MESSAGE_KINDS) {
    const w = await createWorld(t);
    await inStep(w, approvalOf(kind), async ({owner, purchase}) => {
      const input = await w.input(purchase, kind);
      w.onFence = () => replaceLock(w);
      await refuses(w, 'purchase_lane_owner_required', () => w.sign(owner, input));
    });
  }
});

row('a lock file that is replaced during the last authority check of a phase refuses that phase of both paid writes', async t => {
  for (const kind of PAID_KINDS) await stopsSends(t, 'purchase_lane_owner_required', ({w}) => replaceLock(w), PHASES.map(phase => [kind, phase]));
});

row('a lock file whose identity cannot be read refuses a message signature and both paid writes', async t => {
  for (const method of ['fstatSync', 'lstatSync']) {
    const unclear = () => {
      const state = {fails: false};
      return {state, fsImpl: {...fs, [method](target, ...rest) {
        if (state.fails && (method === 'fstatSync' || String(target).endsWith('.purchase-lock'))) throw Object.assign(new Error('injected EIO'), {code: 'EIO'});
        return fs[method](target, ...rest);
      }}};
    };
    const {state, fsImpl} = unclear(), w = await createWorld(t, {fsImpl});
    await inStep(w, 1, async ({owner, purchase}) => {
      const input = await w.input(purchase, 'delegation');
      w.onFence = () => { state.fails = true; };
      await refuses(w, 'purchase_lane_owner_required', () => w.sign(owner, input));
    });
    for (const kind of PAID_KINDS) {
      const {state: paidState, fsImpl: paidFs} = unclear();
      await paidStep(await createWorld(t, {fsImpl: paidFs}), kind, async ({w: world, owner, input}) =>
        stopsAt(world, await world.runPaid(owner, input), 'sign', 'purchase_lane_owner_required', () => { paidState.fails = true; }));
    }
  }
});

row('an approval revision change during the fence read refuses the message signature', async t => {
  const w = await createWorld(t);
  await everyKind(w, async ({owner, purchase, sign}) => {
    w.onFence = () => writeElsewhere(w, owner);
    await refuses(w, CONFLICT, sign, {journal: false});
    assert.deepEqual(w.intents(owner, purchase), []);
    w.reset();
    await sign();
  });
});

row('a kept message request holds no key, RPC authentication header, effect-pass or lock capability, and closing the approval binding drops the kept material and keeps its hashes', async t => {
  const w = await createWorld(t);
  await everyKind(w, async ({owner, purchase, kind, input, sign}) => {
    const {approval, walletRequest, material} = input, slot = `${approval}:${kind}`;
    for (const name of ['authorization', 'effectPass', 'lockOwner'])
      await refuses(w, BAD_MATERIAL, () => w.guard.expect(owner, {...input, material: {...material, [name]: 'x'}}));
    await sign();
    const {bindingHash} = w.section(owner).approvals[purchase.id][approval];
    const {requestHash, materialHashes, ...open} = w.section(owner).useIntents[purchase.id][slot];
    const texts = Object.fromEntries(Object.entries(material).map(([name, value]) => [name, canonicalize(value)]));
    assert.deepEqual(open, {version: 1, closed: false, bindingHash, request: canonicalize(walletRequest), material: texts});
    await w.guard.closeBinding(owner, {purchaseId: purchase.id, approval, reason: 'finished'});
    assert.deepEqual(w.section(owner).useIntents[purchase.id][slot], {version: 1, closed: true, bindingHash, requestHash, materialHashes});
    await refuses(w, 'approval_binding_closed', sign);
    await refuses(w, 'approval_binding_closed', () => w.guard['recordApproval' + approval](owner, purchase['approval' + approval]));
  });
});

row('A repeated close reports the first close', async t => {
  const w = await createWorld(t), purchase = makePurchase(), first = {};
  const close = (owner, approval) => w.guard.closeBinding(owner, {purchaseId: purchase.id, approval});
  await w.journal.withLock(async owner => {
    await w.prepare(owner, purchase);
    await w.guard.recordReapproval(owner, await w.renewal(purchase));
    for (const approval of [1, 2, 'R']) {
      first[approval] = await close(owner, approval);
      assert.equal(first[approval].revision, w.journal.liveView().revision);
      assert.equal(w.section(owner).approvals[purchase.id][approval].closedRevision, first[approval].revision);
      await writeElsewhere(w, owner);
      const saved = w.effects();
      assert.deepEqual(await close(owner, approval), first[approval]);
      assert.deepEqual(w.effects(), saved);
    }
  });
  await w.reopen();
  await w.journal.withLock(async owner => { for (const approval of [1, 2, 'R']) assert.deepEqual(await close(owner, approval), first[approval]); });
  const document = JSON.parse(fs.readFileSync(w.journalFile, 'utf8')), record = document.approvals[purchase.id][1];
  for (const closedRevision of [undefined, document.revision + 1]) {
    record.closedRevision = closedRevision;
    fs.writeFileSync(w.journalFile, JSON.stringify(document));
    await assert.rejects(w.journal.withLock(owner => close(owner, 1)), {code: 'approval_intent_invalid'});
  }
});

row('a failed file sync or an uncertain commit of an approval, a message intent, a renewal or a close gives no result and no signature, and a later valid attempt signs once', async t => {
  const {state, fsImpl} = failingFs(), w = await createWorld(t, {fsImpl});
  for (const [fault, code] of Object.entries(SYNC_FAULTS)) {
    const purchase = w.add(makePurchase()), {id} = purchase;
    const attempt = (work, {expectFault = true} = {}) => w.journal.withLock(async owner => {
      if (expectFault) state.armed = fault;
      const start = w.effects();
      if (!expectFault) return work(owner);
      await assert.rejects(work(owner), {code});
      assert.deepEqual({...w.effects(), journal: null}, {...start, journal: null});
    });
    const twice = async work => { await attempt(work); return attempt(work, {expectFault: false}); };
    await twice(owner => w.guard.recordApproval1(owner, purchase.approval1));
    await twice(owner => w.guard.recordApproval2(owner, purchase.approval2));
    await w.journal.withLock(owner => w.prepare(owner, purchase));
    for (const kind of MESSAGE_KINDS) {
      const input = await w.input(purchase, kind), start = w.artifacts();
      const sign = owner => w.step(owner, purchase, approvalOf(kind), () => w.sign(owner, input));
      await attempt(sign);
      // An uncertain write may have used the approval proof, and a used proof never signs.
      if (kind === 'approval-proof' && fault === 'directory') await w.journal.withLock(owner => refuses(w, SPENT, () => sign(owner)));
      else {
        await attempt(sign, {expectFault: false});
        assert.equal(w.artifacts(), start + 1);
      }
    }
    const renewal = await w.renewal(purchase);
    await attempt(owner => w.guard.recordReapproval(owner, renewal));
    await w.journal.withLock(async owner => {
      await refuses(w, 'approval_selection_invalid', () => w.guard.recordReapproval(owner, renewal));
      const {round} = await w.guard.recordReapproval(owner, await w.renewal(purchase));
      assert.equal(round, fault === 'directory' ? 2 : 1);
    });
    for (const approval of [1, 2, 'R']) {
      const {revision} = await twice(owner => w.guard.closeBinding(owner, {purchaseId: id, approval}));
      await w.journal.withLock(owner => assert.equal(w.section(owner).approvals[id][approval].closedRevision, revision));
    }
  }
});

row('a process that stops after saving an approval or a message intent can repeat it: the same bytes sign, and the approval proof stays used', async t => {
  const w = await createWorld(t), purchase = w.add(makePurchase()), stopped = Object.assign(new Error('stopped'), {code: 'stopped'});
  const record = owner => w.guard.recordApproval1(owner, purchase.approval1);
  const {revision} = await w.journal.withLock(record);
  await w.reopen();
  assert.deepEqual(await w.journal.withLock(record), {revision}, 'the same approval is found again and written once');
  await w.journal.withLock(owner => w.prepare(owner, purchase));
  for (const kind of MESSAGE_KINDS) {
    const input = await w.input(purchase, kind), start = w.artifacts();
    const sign = owner => w.step(owner, purchase, approvalOf(kind), () => w.sign(owner, input));
    w.onUpdate = () => { throw stopped; };
    await assert.rejects(w.journal.withLock(sign), {code: 'stopped'});
    assert.equal(w.artifacts(), start);
    w.reset();
    await w.reopen();
    if (kind === 'approval-proof') await w.journal.withLock(owner => refuses(w, SPENT, () => sign(owner)));
    else await w.journal.withLock(sign);
  }
});

row("the signer signs only inside the adapter's registered lock-owned step: nested use takes no second lock, and a request outside a step refuses with zero key signatures", async t => {
  const w = await createWorld(t);
  let left;
  await everyKind(w, async ({owner, purchase, kind, input, sign}) => {
    const {id} = purchase, approval = approvalOf(kind), begin = {purchaseId: id, operationId: id, approval, deadlineAt: NOW + 1000};
    await sign();
    assert.equal((await w.guard.retained({purchaseId: id, approval, kind})).request.message, input.walletRequest.message);
    assert.throws(() => w.guard.beginStep(owner, begin), {code: 'approval_step_active'});
    assert.throws(() => w.guard.beginStep(owner, {...begin, stillCovers: 'payment'}), TypeError);
    await refuses(w, 'purchase_lane_owner_required', () => w.guard.expect({}, input));
    left = {owner, input};
  });
  await refuses(w, 'approval_step_required', () => w.request(left.input.walletRequest.message));
  // A callback that ends without ending its step leaves nothing that signs, and the next owner can begin.
  const purchase = makePurchase(), {id} = purchase, begin = {purchaseId: id, operationId: id, approval: 1, deadlineAt: NOW + 1000};
  await w.journal.withLock(async owner => {
    await w.prepare(owner, purchase);
    assert.throws(() => w.guard.beginStep(left.owner, begin), {code: 'purchase_lane_owner_required'});
    assert.throws(() => w.guard.beginStep(owner, {...begin, operationId: 'other'}), {code: 'approval_binding_invalid'});
    for (const deadlineAt of [0, NaN, undefined, Infinity, 'Infinity', String(NOW + 1000), NOW + 1000.5]) assert.throws(() => w.guard.beginStep(owner, {...begin, deadlineAt}), {code: 'unavailable'});
    w.guard.beginStep(owner, begin);
  });
  await refuses(w, 'purchase_lane_owner_required', () => w.request(left.input.walletRequest.message));
  const input = await w.input(purchase, 'delegation');
  await w.journal.withLock(owner => w.step(owner, purchase, 1, () => w.sign(owner, input)));
});

row('a guard request after close refuses wallet_closed', async t => {
  const w = await createWorld(t);
  for (const kind of MESSAGE_KINDS) {
    const approval = approvalOf(kind);
    await inStep(w, approval, async ({owner, purchase}) => {
      const {id} = purchase, input = await w.input(purchase, kind);
      w.onFence = () => w.guard.close();
      await refuses(w, 'wallet_closed', () => w.sign(owner, input));
      w.guard.close();
      for (const call of [() => w.guard.expect(owner, input), () => w.request(input.walletRequest.message), () => w.guard.finalCheck({phase: 'sign'}),
        () => w.guard.requireOpenApproval({purchaseId: id, approval}), () => w.guard.retained({purchaseId: id, approval, kind}),
        () => w.guard.beginStep(owner, {purchaseId: id, operationId: id, approval, deadlineAt: NOW + 1000}),
        () => w.guard['recordApproval' + approval](owner, purchase['approval' + approval])]) await refuses(w, 'wallet_closed', call);
    });
    w.reset();
    await w.reopen();
  }
});

row('Approval 2 records only the fee limit that the CREATE left, and refuses every other limit and any purchase that differs from Approval 1', async t => {
  const w = await createWorld(t), ceiling = BigInt(PAID_WRITE_FEE_CEILING_OS);
  await w.journal.withLock(async owner => {
    const {approval1, approval2} = w.add(makePurchase()), record = change => () => w.guard.recordApproval2(owner, {...approval2, ...change});
    await refuses(w, 'approval_binding_invalid', record({}));
    await w.guard.recordApproval1(owner, approval1);
    await refuses(w, 'approval_binding_invalid', () => w.guard.recordApproval2(owner, without(approval2, ['feeCeilingOs'])));
    for (const feeCeilingOs of [undefined, null, '', '0', '-1', '+1', '01', '1.0', ' 1', '1 ', 1, Number(ceiling), String(ceiling + 1n), '9'.repeat(39)])
      await refuses(w, 'approval_binding_invalid', record({feeCeilingOs}));
    for (const change of [{priceOs: '2'}, {payee: OTHER_PAYEE}, {seller: OTHER_CLAIM}, {buyer: OTHER_CLAIM}, {jobId: 'other'}, {operationId: 'other'},
      {address: OTHER_PAYEE}]) await refuses(w, 'approval_binding_invalid', record(change));
    await record({})();
    // From the gas alone, which is the least a payment costs, up to the whole installed limit.
    for (const limitOs of [DEM, 2n * DEM, 15n * DEM + 1n, ceiling - 1n, ceiling]) {
      const {id, ...purchase} = w.add(makePurchase({feeCeilingOs: String(limitOs)}));
      await w.guard.recordApproval1(owner, purchase.approval1);
      for (const other of [limitOs - 1n, limitOs + 1n, ceiling].filter(os => os !== limitOs))
        await refuses(w, 'approval_binding_invalid', () => w.guard.recordApproval2(owner, {...purchase.approval2, feeCeilingOs: String(other)}));
      await w.guard.recordApproval2(owner, purchase.approval2);
      const {approvals} = JSON.parse(fs.readFileSync(w.journalFile, 'utf8'));
      assert.deepEqual(JSON.parse(approvals[id][2].binding), purchase.approval2);
    }
  });
});

/** Give the saved purchase another signed CREATE, one that cost `costOs`, or any other Agreement. */
const resave = (w, {id, operation}, agreement) => {
  const other = structuredClone(operation);
  other.state.protocol.agreement = typeof agreement === 'bigint' ? signedCreate(BUYER_ADDRESS, agreement) : agreement;
  w.operations.set(id, other);
};
/** What the SDK itself answers when nothing, or nothing readable, is left for a payment. */
const NO_ROOM = 'write-fee-cap';

row('a purchase whose CREATE used the whole fee limit, or whose CREATE cost cannot be read, gets no Approval 2 and signs nothing', async t => {
  const w = await createWorld(t), ceiling = BigInt(PAID_WRITE_FEE_CEILING_OS);
  await w.journal.withLock(async owner => {
    const unreadable = signedCreate(BUYER_ADDRESS, CREATE_COST);
    unreadable.signedProjection.content.transaction_fee.network_fee = '1';
    const spent = {whole: ceiling, 'over it': ceiling + 1n, 'all but one unit of the gas': ceiling - DEM + 1n, 'a changed copy': unreadable, 'no signed copy': {}, 'another wallet': signedCreate(OTHER_PAYEE, CREATE_COST)};
    for (const [name, agreement] of Object.entries(spent)) {
      const purchase = w.add(makePurchase()), {id, approval1, approval2} = purchase;
      await w.guard.recordApproval1(owner, approval1);
      resave(w, purchase, agreement);
      const facts = ({constructor, code, message, details}) => [constructor, code, message, details];
      let sdk;
      try { paymentFeeCeilingOs(w.operations.get(id), PAID_WRITE_FEE_CEILING_OS); } catch (error) { sdk = facts(error); }
      for (const feeCeilingOs of [approval2.feeCeilingOs, PAID_WRITE_FEE_CEILING_OS, String(DEM), '1']) await refuses(w, NO_ROOM, async () => {
        try { await w.guard.recordApproval2(owner, {...approval2, feeCeilingOs}); } catch (error) { assert.deepEqual(facts(error), sdk, name); throw error; }
      });
      assert.equal(w.section(owner).approvals[id][2], undefined, name);
      await refuses(w, 'approval_binding_missing', () => w.step(owner, purchase, 2, assert.fail, {stages: []}));
    }
  });
});

row('a payment is compared again with what the CREATE left, before its record, its refresh and its claim', async t => {
  const w = await createWorld(t);
  await paidStep(w, 'payment', async ({owner, purchase, input}) => {
    const view = await w.preview(input), shown = w.decide(view), {signedProjection, anchorReceipt} = purchase.operation.state.protocol.agreement;
    /** Every saved purchase that leaves another limit, and one that leaves none. */
    const refusesOthers = async (save, changed) => {
      for (const costOs of [CREATE_COST - 1n, CREATE_COST + 1n]) { resave(w, purchase, costOs); await refuses(w, changed, save); }
      resave(w, purchase, BigInt(PAID_WRITE_FEE_CEILING_OS));
      await refuses(w, NO_ROOM, save);
      resave(w, purchase, {signedProjection, anchorReceipt});
    };
    await refusesOthers(() => w.record(owner, shown), BAD_MATERIAL);
    assert.equal(savedMarks(w, input).slot, null);
    await w.record(owner, shown);
    w.node({height: 2, networkFee: 2});
    const freshView = await w.preview(input), fresh = w.decide(freshView);
    await refusesOthers(() => w.refresh(owner, fresh), BAD_MATERIAL);
    await w.refresh(owner, fresh);
    const permit = await w.permit(freshView);
    // The saved purchase changes during the last look at the network, so only the check inside the claim can see it.
    w.onFence = () => resave(w, purchase, CREATE_COST + 1n);
    await refuses(w, BAD_MATERIAL, () => w.claim(owner, fresh));
    assert.deepEqual([savedMarks(w, input).slot, savedMarks(w, input).entry], ['approved', 'approved']);
    await refusesPhases(w, UNCLAIMED);
    const start = w.effects(), answer = await w.send(fresh.originalRequest, permit, fresh.material.feeCeilingOs), end = w.effects();
    assert.equal(answer.success, false);
    assert.deepEqual([end.transactionSignatures, end.dispatches], [start.transactionSignatures, start.dispatches]);
  });
});

row('a payment recorded under an approval with the full installed limit is refused when the CREATE cost something', async t => {
  const w = await createWorld(t), purchase = makePurchase(), full = {...purchase, approval2: {...purchase.approval2, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS}};
  await w.journal.withLock(async owner => {
    // An approval of an older version, which had no such check. Only the comparison of the payment is left to refuse it.
    await w.preparePaid(owner, purchase, 'payment', {approvals: [1]});
    await w.journal.updateApprovals(owner, section => addBinding(section, {purchaseId: purchase.id, approval: 2, binding: full.approval2}));
    await refuses(w, 'approval_binding_invalid', () => w.guard.recordApproval2(owner, full.approval2));
    await w.step(owner, purchase, 2, async () => {
      const shown = w.decide(await w.preview(await w.paidInput(owner, full, 'payment')));
      assert.equal(shown.content.content.feeCeilingOs, PAID_WRITE_FEE_CEILING_OS);
      await refuses(w, BAD_MATERIAL, () => w.record(owner, shown));
      await refusesPhases(w, UNCLAIMED);
    });
  });
});

row('the payment page shows the limit that Approval 2 holds and the SDK gives, and the payment is sent once under it', async t => {
  const w = await createWorld(t);
  await paidStep(w, 'payment', async ({owner, purchase, input}) => {
    const {id, operation, approval2: {feeCeilingOs}} = purchase, view = await w.preview(input), shown = w.decide(view);
    const card = paymentWriteCard({purchaseId: id, operationId: id, content: shown.content, feeCeilingOs, chargedOs: String(CREATE_COST)});
    assert.equal(feeCeilingOs, paymentFeeCeilingOs(operation, PAID_WRITE_FEE_CEILING_OS));
    assert.deepEqual(card.rows.filter(([name]) => /^Fee limit|^Already/.test(name)), [['Fee limit for this write', '15 DEM'], ['Already charged for this purchase', '3 DEM']]);
    assert.equal(JSON.parse(w.section(owner).approvals[id][2].binding).feeCeilingOs, feeCeilingOs);
    await w.record(owner, shown);
    const permit = await w.permit(view);
    await w.claim(owner, shown);
    await sendsOnce(w, {shown, permit});
  });
});

row('a payee that leaves the allowed list after its approval refuses the next signature for Start, Pay and a renewal', async t => {
  const w = await createWorld(t);
  await everyKind(w, async ({owner, purchase, kind, input, sign}) => {
    const {id} = purchase, approval = approvalOf(kind);
    w.allowed = new Set([purchase.approval2.payee]);
    await sign();
    w.allowed = new Set([OTHER_PAYEE]);
    for (const call of [sign, () => w.request(input.walletRequest.message), () => w.guard.requireOpenApproval({purchaseId: id, approval}),
      ...PHASES.map(phase => () => w.guard.finalCheck({phase}))]) await refuses(w, 'purchase_payee_not_allowed', call);
    const other = makePurchase();
    await refuses(w, 'purchase_payee_not_allowed', () => w.guard.recordApproval1(owner, other.approval1));
    const renewal = await w.renewal(purchase);
    await refuses(w, 'purchase_payee_not_allowed', () => w.guard.recordReapproval(owner, renewal));
  });
  await inStep(w, 1, async ({owner, purchase}) => {
    const input = await w.input(purchase, 'delegation');
    w.onFence = () => { w.allowed = new Set(); };
    await refuses(w, 'purchase_payee_not_allowed', () => w.sign(owner, input));
  });
  // A check that answers later has not allowed anything yet.
  const late = await createWorld(t, {wallet: false, ports: {assertPayeeAllowed: async () => {}}});
  await late.journal.withLock(owner => refuses(late, 'purchase_payee_not_allowed', () => late.guard.recordApproval1(owner, makePurchase().approval1)));
});

/** Record one renewal of a prepared purchase and run `work` under it, in a registered step unless `stages` says otherwise. */
const renewed = (w, work, {purchase = makePurchase(), ...step} = {}) => w.journal.withLock(async owner => {
  await w.prepare(owner, purchase);
  const renewal = await w.renewal(purchase), recorded = await w.guard.recordReapproval(owner, renewal);
  const input = await w.renewalInput(purchase, renewal);
  return w.step(owner, purchase, 'R', () => work({owner, purchase, renewal, recorded, input}), {stages: ['anchor'], ...step});
});
/** The renewal record the journal must hold. */
function renewalRecord({operation: {id, terms}}, {payload, message, expiresAt}, round) {
  const body = {version: 1, round, operationId: id, sessionPublicKey: payload.sessionPublicKey, messageSha256: sha256Hex(message),
    listingPin: terms.listing, seller: terms.seller.claim, jobId: terms.protocol.jobId, expiresAt};
  return {...body, bindingHash: sha256Hex(canonicalize(body)), closed: false};
}

row('a re-approval opens exactly one delegation slot for exactly the renewed payload: its bytes are approved once and identical bytes again, while another payload, another key, another kind, and every Approval 1 and Approval 2 slot stay refused', async t => {
  const w = await createWorld(t);
  await renewed(w, async ({owner, purchase, renewal, recorded, input}) => {
    assert.deepEqual(recorded, {revision: recorded.revision, round: 1, payloadHash: sha256Hex(renewal.message)});
    assert.deepEqual(w.section(owner).approvals[purchase.id].R, renewalRecord(purchase, renewal, 1));
    const {sessionPublicKey, expiresAt, payload} = {...renewal, ...renewal.payload, expiresAt: renewal.expiresAt};
    assert.deepEqual(w.guard.reapproval(purchase.id), {round: 1, sessionPublicKey, expiresAt, open: true});
    assert.equal(payload.expiresAt, NOW + 30 * MINUTE);
    const others = [];
    for (const change of [{sessionPublicKey: sha256Hex('another')}, {notBefore: NOW - 1}]) others.push(await w.renewalInput(purchase, await w.renewal(purchase, change)));
    for (const other of others) await refuses(w, BAD_MATERIAL, () => w.sign(owner, other));
    const signature = await w.sign(owner, input);
    assert.equal(await w.sign(owner, input), signature);
    for (const other of others) await refuses(w, SPENT, () => w.sign(owner, other));
    for (const kind of MESSAGE_KINDS) {
      const refused = await w.input(purchase, kind);
      await refuses(w, 'approval_binding_invalid', () => w.sign(owner, refused));
      if (kind !== 'delegation') await refuses(w, UNKNOWN, () => w.sign(owner, {...refused, approval: 'R'}));
    }
    assert.deepEqual(w.intents(owner, purchase), ['R1:delegation']);
  });
});

row('a re-approval is refused before it is recorded when no Approval 1 binding exists, when its payload or message differs from the approved purchase, or when the page selection is missing, stale, used or for other bytes', async t => {
  const w = await createWorld(t);
  await w.journal.withLock(async owner => {
    const purchase = makePurchase(), record = renewal => w.guard.recordReapproval(owner, renewal);
    w.add(purchase);
    await refuses(w, 'approval_binding_invalid', async () => record(await w.renewal(purchase)));
    await w.prepare(owner, purchase);
    const original = purchase.operation.state.protocol.sessionDelegation.payload, {expiresAt, listingPin} = original;
    const changes = [{buyer: OTHER_CLAIM}, {seller: OTHER_CLAIM}, {listingPin: {...listingPin, version: 2}}, {jobId: '01K7FZ8Q9W3V5T2R1N0M8K6J4J'},
      {expiresAt: expiresAt - 1}, {expiresAt: expiresAt + 1}, {expiresAt: purchase.approval1.expiresAt}, {expiresAt: NOW + 25 * MINUTE}, {expiresAt: String(expiresAt)},
      {expiresAt: 2 ** 53}, {buyer: 1}, {buyer: BUYER_ADDRESS}, {notBefore: expiresAt}, {sessionPublicKey: 'short'}, {note: 'extra'}];
    for (const change of changes) await refuses(w, BAD_MATERIAL, async () => record(await w.renewal(purchase, change)));
    for (const name of Object.keys(original)) {
      const renewal = await w.renewal(purchase), payload = {...renewal.payload};
      delete payload[name];
      const partial = {...renewal, payload, message: 'dacs-seller-http:v1:delegation:' + canonicalize(payload)};
      await refuses(w, BAD_MATERIAL, () => record({...partial, approvedSelection: w.select(partial)}));
    }
    for (const saved of [undefined, {payload: {...original, buyer: OTHER_CLAIM}}, {payload: {...original, expiresAt: NOW}}]) {
      const operation = structuredClone(purchase.operation);
      operation.state.protocol.sessionDelegation = saved;
      const renewal = await w.renewal(purchase);
      w.operations.set(purchase.id, operation);
      await refuses(w, BAD_MATERIAL, () => record(renewal));
      w.operations.set(purchase.id, purchase.operation);
    }
    // The saved delegation changes while the message is being rebuilt.
    const late = await w.renewal(purchase), moved = structuredClone(purchase.operation);
    moved.state.protocol.sessionDelegation.payload.notBefore--;
    await refuses(w, BAD_MATERIAL, () => { const pending = record(late); w.operations.set(purchase.id, moved); return pending; });
    w.operations.set(purchase.id, purchase.operation);
    const other = await w.renewal(purchase, {sessionPublicKey: sha256Hex('another')}), good = await w.renewal(purchase);
    await refuses(w, BAD_MATERIAL, () => { const wrong = {...good, message: good.message + ' '}; return record({...wrong, approvedSelection: w.select(wrong)}); });
    for (const approvedSelection of [undefined, {}, other.approvedSelection, late.approvedSelection])
      await refuses(w, 'approval_selection_invalid', () => record({...good, approvedSelection}));
    for (const [change, code] of [[{expiresAt: undefined}, 'approval_binding_invalid'], [{expiresAt: -1}, 'approval_binding_invalid'],
      [{expiresAt: 2 ** 53}, 'approval_binding_invalid'], [{expiresAt: NOW}, 'approval_expired'], [{operationId: 'other'}, 'approval_binding_invalid']]) {
      const wrong = {...good, ...change};
      await refuses(w, code, () => record({...wrong, approvedSelection: w.select(wrong)}));
    }
    w.now = expiresAt;
    await refuses(w, BAD_MATERIAL, async () => record(await w.renewal(purchase, {}, expiresAt + MINUTE)));
    w.reset();
    assert.equal(w.guard.reapproval(purchase.id), null);
    assert.equal((await record({...good, approvedSelection: w.select(good)})).round, 1);
    await w.guard.closeBinding(owner, {purchaseId: purchase.id, approval: 1});
    await refuses(w, 'approval_binding_closed', async () => record(await w.renewal(purchase)));
  });
  // A selection check that answers later has not used up anything yet.
  const late = await createWorld(t, {wallet: false, ports: {consumeApprovedSelection: async () => {}}}), waiting = makePurchase();
  await late.journal.withLock(async owner => {
    await late.prepare(owner, waiting);
    await refuses(late, 'approval_selection_invalid', async () => late.guard.recordReapproval(owner, await late.renewal(waiting)));
  });
});

row('a second live re-approval closes the earlier round, which never signs again', async t => {
  const w = await createWorld(t), purchase = makePurchase();
  let second;
  await renewed(w, async ({owner, input}) => {
    await w.sign(owner, input);
    second = await w.renewal(purchase, {sessionPublicKey: sha256Hex('second')});
    assert.equal((await w.guard.recordReapproval(owner, second)).round, 2);
    await refuses(w, 'approval_binding_changed', () => w.sign(owner, input));
    await refuses(w, 'approval_binding_changed', () => w.request(input.walletRequest.message));
  }, {purchase});
  await w.journal.withLock(owner => w.step(owner, purchase, 'R', async () => {
    const input = await w.renewalInput(purchase, second);
    await w.sign(owner, input);
    await refuses(w, SPENT, async () => w.sign(owner, await w.renewalInput(purchase, await w.renewal(purchase))));
  }, {stages: ['anchor']}));
  const start = w.artifacts();
  await w.reopen();
  const {approvals, useIntents} = await w.journal.read(), {[`R1:delegation`]: earlier, 'R2:delegation': current} = useIntents[purchase.id];
  assert.deepEqual(approvals[purchase.id].R, renewalRecord(purchase, second, 2));
  assert.deepEqual(Object.keys(earlier).sort(), ['bindingHash', 'closed', 'materialHashes', 'requestHash', 'version']);
  assert.deepEqual([earlier.closed, current.closed, w.artifacts()], [true, false, start]);
});

row('a renewal, its step and its signature refuse while stopped, outside the owned lock and after the renewal expires', async t => {
  const w = await createWorld(t);
  let released;
  await renewed(w, async ({owner, purchase, input, renewal}) => {
    released = {owner, input, purchase};
    w.stop();
    for (const call of [() => w.sign(owner, input), () => w.guard.requireOpenApproval({purchaseId: purchase.id, approval: 'R'}),
      async () => w.guard.recordReapproval(owner, await w.renewal(purchase))]) await refuses(w, 'writes_stopped', call);
    w.reset();
    w.now = renewal.expiresAt;
    await refuses(w, 'approval_expired', () => w.guard.requireOpenApproval({purchaseId: purchase.id, approval: 'R'}));
    assert.equal(w.guard.reapproval(purchase.id).open, false);
    await refuses(w, 'approval_expired', () => w.sign(owner, input));
    w.reset();
  }, {deadlineAt: LATE});
  const {owner, input, purchase} = released, renewal = await w.renewal(purchase);
  await refuses(w, 'purchase_lane_owner_required', () => w.guard.recordReapproval(owner, renewal));
  await refuses(w, 'approval_step_required', () => w.request(input.walletRequest.message));
});

row('an open renewal passes the approval check past Approval 1’s expiry but refuses every transaction phase', async t => {
  const w = await createWorld(t), purchase = makePurchase({expiresAt: NOW + MINUTE}), {id} = purchase;
  await renewed(w, async ({owner, input}) => {
    Object.assign(w, {now: NOW + 2 * MINUTE, elapsed: 2 * MINUTE});
    w.guard.requireOpenApproval({purchaseId: id, approval: 'R'});
    for (const phase of PHASES) await refuses(w, 'approval_write_unclaimed', () => w.guard.finalCheck({phase}));
    await refuses(w, UNKNOWN, () => w.guard.finalCheck({phase: 'other'}));
    await refuses(w, 'approval_expired', () => w.guard.requireOpenApproval({purchaseId: id, approval: 1}));
    await w.sign(owner, input);
  }, {purchase, deadlineAt: LATE});
});

row('A renewal without a registered stage can only read', async t => {
  const w = await createWorld(t);
  await renewed(w, async ({owner, purchase, input}) => {
    w.lane.coverage({purchaseId: purchase.id, stage: 'anchor'});
    w.guard.requireOpenApproval({purchaseId: purchase.id, approval: 'R'});
    assert.equal(w.guard.reapproval(purchase.id).open, true);
    await refuses(w, UNCOVERED, () => w.sign(owner, input));
    await refuses(w, UNCOVERED, () => w.request(input.walletRequest.message));
    for (const phase of PHASES) await refuses(w, UNCOVERED, () => w.guard.finalCheck({phase}));
  }, {stages: []});
});

row('a step under a missing, closed or expired re-approval is refused before it begins, and nothing falls back to Approval 1', async t => {
  const w = await createWorld(t);
  await w.journal.withLock(async owner => {
    const purchase = makePurchase(), {id} = purchase, stages = ['anchor'];
    const refused = async code => {
      await refuses(w, code, () => w.step(owner, purchase, 'R', assert.fail, {stages}));
      await refuses(w, code, () => w.guard.requireOpenApproval({purchaseId: id, approval: 'R'}));
    };
    await w.prepare(owner, purchase);
    await refused('approval_binding_missing');
    await w.guard.recordReapproval(owner, await w.renewal(purchase, {}, NOW + 1));
    w.now = NOW + 1;
    await refused('approval_expired');
    w.reset();
    await w.guard.closeBinding(owner, {purchaseId: id, approval: 'R'});
    await refused('approval_binding_closed');
    for (const approval of [3, '1', undefined]) await refuses(w, UNKNOWN, () => w.step(owner, purchase, approval, assert.fail, {stages}));
  });
});

const NO_OWNER = 'purchase_lane_owner_required';

row('an approval is checked before the step with the live owner', async t => {
  const w = await createWorld(t, {wallet: false}), purchase = makePurchase(), approvals = [1, 2, 'R'];
  const check = (approval, ...given) => w.guard.requireOpenApproval({purchaseId: purchase.id, approval}, ...given);
  await w.journal.withLock(async owner => {
    await w.prepare(owner, purchase);
    await w.guard.recordReapproval(owner, await w.renewal(purchase));
  });
  await w.journal.withLock(async owner => {
    for (const approval of approvals) await refuses(w, NO_OWNER, () => check(approval));
    const start = w.effects();
    for (const approval of approvals) assert.equal(check(approval, owner), undefined);
    assert.deepEqual(w.effects(), start);
  });
});

row('an approval check refuses an owner that is released, foreign or missing', async t => {
  const w = await createWorld(t, {wallet: false}), other = await createWorld(t, {wallet: false}), purchase = makePurchase();
  const check = (...given) => w.guard.requireOpenApproval({purchaseId: purchase.id, approval: 1}, ...given);
  let released;
  await w.journal.withLock(async owner => {
    released = owner;
    await w.prepare(owner, purchase);
  });
  // The foreign owner holds the lock of its own journal all the while.
  await other.journal.withLock(foreign => w.journal.withLock(async owner => {
    check(owner);
    for (const given of [released, foreign, {}, null, undefined]) await refuses(w, NO_OWNER, () => check(given));
    // The live owner is still the last one, so a fallback to it would have passed.
    check();
  }));
});

row('an approval check refuses while another purchase has the step', async t => {
  const w = await createWorld(t, {wallet: false}), asked = makePurchase(), running = makePurchase();
  const check = (owner, {id}) => w.guard.requireOpenApproval({purchaseId: id, approval: 1}, owner);
  await w.journal.withLock(async owner => {
    for (const purchase of [asked, running]) await w.prepare(owner, purchase);
    await w.step(owner, running, 1, async () => {
      await refuses(w, 'approval_step_active', () => check(owner, asked));
      check(owner, running);
    });
    check(owner, asked);
    // This step is never ended.
    w.guard.beginStep(owner, {purchaseId: running.id, operationId: running.id, approval: 1, deadlineAt: NOW + 10_000});
    await refuses(w, 'approval_step_active', () => check(owner, asked));
  });
  // Its lock is gone, so it is a step no more and keeps no other purchase waiting.
  await w.journal.withLock(async owner => check(owner, asked));
});

row('an approval check with an owner refuses an expired or closed approval, a payee no longer allowed and a changed purchase', async t => {
  const w = await createWorld(t, {wallet: false}), purchase = makePurchase(), {id, operation, approval1, approval2} = purchase;
  await w.journal.withLock(async owner => {
    await w.prepare(owner, purchase);
    const renewal = await w.renewal(purchase), ends = {1: approval1.expiresAt, 2: approval2.expiresAt, R: renewal.expiresAt};
    await w.guard.recordReapproval(owner, renewal);
    const dearer = structuredClone(operation);
    put(dearer, 'terms.price.amountOs', '2');
    for (const approval of ['R', 2, 1]) {
      const check = () => w.guard.requireOpenApproval({purchaseId: id, approval}, owner);
      for (const [code, change] of [['writes_stopped', w.stop], ['approval_expired', () => { w.now = ends[approval]; }],
        ['purchase_payee_not_allowed', () => { w.allowed = new Set([OTHER_PAYEE]); }], [BAD_MATERIAL, () => { w.operations.set(id, dearer); }],
        [BAD_MATERIAL, () => { w.operations.delete(id); }]]) {
        change();
        await refuses(w, code, check);
        w.reset();
        w.operations.set(id, operation);
        check();
      }
      w.now = ends[approval] - 1;
      check();
      w.reset();
      await w.guard.closeBinding(owner, {purchaseId: id, approval});
      await refuses(w, 'approval_binding_closed', check);
    }
  });
});

row('the approval check with one argument stays as it was', async t => {
  const w = await createWorld(t, {wallet: false}), purchase = makePurchase(), {id} = purchase, check = () => w.guard.requireOpenApproval({purchaseId: id, approval: 1});
  await inStep(w, 1, async () => {
    check();
    const dearer = structuredClone(purchase.operation);
    put(dearer, 'terms.price.amountOs', '2');
    w.operations.set(id, dearer);
    check();
  }, {purchase});
  await refuses(w, NO_OWNER, check);
});

row('capacity exhaustion retains completed records and refuses a new approval', async t => {
  const {state, fsImpl} = failingFs(), w = await createWorld(t, {fsImpl}), waiting = makePurchase(), refused = w.add(makePurchase());
  const fileSize = () => fs.statSync(w.journalFile).size;
  await everyKind(w, async ({owner, purchase, kind, sign}) => {
    await sign();
    await w.guard.closeBinding(owner, {purchaseId: purchase.id, approval: approvalOf(kind)});
  });
  // With room, a purchase of the same shape is approved, reserved and signed once. Its saves give the sizes used below.
  const control = makePurchase(), sizes = [fileSize()], controlInput = await w.input(control, 'delegation');
  await w.journal.withLock(async owner => {
    await w.prepare(owner, control, {approvals: [1], reserve: false});
    sizes.push(fileSize());
    await w.prepare(owner, control, {approvals: []});
    sizes.push(fileSize());
    const before = w.effects();
    await w.step(owner, control, 1, () => w.sign(owner, controlInput));
    sizes.push(fileSize());
    const {grants, artifactSignatures} = w.effects();
    assert.deepEqual([grants, artifactSignatures], [before.grants + 1, before.artifactSignatures + 1]);
  });
  const [binding, , intent] = [1, 2, 3].map(n => sizes[n] - sizes[n - 1]);
  await w.reopen();
  await w.journal.withLock(owner => assert.deepEqual(w.intents(owner, control), ['1:delegation']));
  // The waiting purchase started with room. As an older version could, other records then fill the file until its first use no longer fits.
  await w.journal.withLock(owner => w.prepare(owner, waiting, {approvals: [1]}));
  const sizeOf = value => Buffer.byteLength(JSON.stringify(value)), fillerId = n => 'pur_filler' + String(n).padStart(10, '0'), entrySize = sizeOf({[fillerId(0)]: walletEntry(fillerId(0))}) - 1;
  const spare = 64, count = Math.floor((PURCHASE_JOURNAL_MAX_BYTES - fileSize() - spare) / entrySize);
  await w.journal.update(document => { for (let n = 0; n < count; n++) document.entries[fillerId(n)] = walletEntry(fillerId(n)); });
  const full = await w.journal.read(), room = PURCHASE_JOURNAL_MAX_BYTES - fileSize();
  assert.ok(room >= 0 && room < Math.min(binding, intent), 'neither a first use nor one more approval fits');
  const tooLarge = error => {
    assert.deepEqual([error.message, error.code, error.cause],
      [`The purchase history is full. The payment of purchase ${waiting.id} was not sent. Close this purchase and start a new one.`, 'purchase_history_full', undefined]);
    return true;
  };
  const input = await w.input(waiting, 'delegation');
  for (let round = 0; round < 2; round++) {
    const start = {...w.effects(), created: state.created};
    await w.journal.withLock(async owner => {
      await assert.rejects(w.guard.recordApproval1(owner, refused.approval1), {code: 'purchase_history_full'});
      await assert.rejects(w.step(owner, waiting, 1, () => w.sign(owner, input)), tooLarge);
      assert.deepEqual(w.intents(owner, waiting), []);
      assert.deepEqual(w.section(owner), {approvals: full.approvals, useIntents: full.useIntents});
    });
    assert.deepEqual({...w.effects(), created: state.created}, start);
    await w.reopen();
    assert.deepEqual(await w.journal.read(), full);
  }
});

/** Finished approvals leave the journal only while it is larger than this. */
const ARCHIVE_ABOVE = 524_288;
const FINISHED = idOf(9001), NEXT = idOf(9002);
const recordNext = w => w.journal.withLock(owner => w.guard.recordApproval1(owner, approvalsOf(NEXT, {now: w.now}).approval1));

row('a small journal is not touched and a full one makes room before the new approval', async t => {
  for (const above of [0, 1]) {
    const saves = [], asked = [], held = file => Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).approvals ?? {}).sort();
    const fsImpl = {...fs, renameSync(from, to) {
      fs.renameSync(from, to);
      const name = basename(to).split('.').at(-2);
      saves.push(name === 'purchases' ? held(to) : name);
    }};
    const w = await createWorld(t, {wallet: false, fsImpl, ports: {readOperation(id) { asked.push(id); return w.operations.get(id); }}});
    await w.journal.withLock(owner => finish(w, owner, FINISHED));
    await fillTo(w.journal, ARCHIVE_ABOVE + above);
    assert.equal(fs.statSync(w.journalFile).size, ARCHIVE_ABOVE + above);
    const start = {...w.effects(), journal: null};
    for (const list of [saves, asked]) list.length = 0;
    await recordNext(w);
    // One byte above, the finished approval is in the archive and out of the journal before the new one is saved.
    assert.deepEqual(saves, above ? ['purchase-approvals', [], [NEXT]] : [[FINISHED, NEXT]]);
    assert.deepEqual(asked, above ? [FINISHED] : []);
    for (const list of [saves, asked]) list.length = 0;
    await recordNext(w);
    assert.deepEqual([saves, asked], [[], []], 'a repeat for a purchase in the journal starts no move');
    assert.deepEqual({...w.effects(), journal: null}, start);
  }
});

row('a purchase whose payment is in flight in the wallet stays, and a move signs, sends and grants nothing', async t => {
  const w = await createWorld(t), purchase = makePurchase(), {id} = purchase;
  await paidStep(w, 'payment', ({owner, input}) => w.runPaid(owner, input), {purchase});
  await w.journal.withLock(async owner => {
    for (const approval of [1, 2]) await w.guard.closeBinding(owner, {purchaseId: id, approval});
    // A payment without a saved result keeps the room for one, so this one is settled through the lane.
    for (const stage of ['anchor', 'payment']) await w.settle(owner, id, stage);
    w.operations.set(id, completed());
    await finish(w, owner, FINISHED);
  });
  await fillTo(w.journal, ARCHIVE_ABOVE + 1);
  const start = {...w.effects(), journal: null};
  await recordNext(w);
  assert.deepEqual({...w.effects(), journal: null}, start);
  const {active, entries, approvals} = JSON.parse(fs.readFileSync(w.journalFile, 'utf8')), {moved} = JSON.parse(fs.readFileSync(filesOf(join(w.dir, 'keys')).archive, 'utf8'));
  assert.deepEqual([active, entries[id].payment], [id, 'issued']);
  assert.deepEqual([Object.keys(moved), Object.keys(approvals).sort()], [[FINISHED], [id, NEXT].sort()]);
});

row('the first wallet message is signed only when it rebuilds from the saved purchase and matches Approval 1', async t => {
  const w = await createWorld(t), at = path => 'state.protocol.sessionBegin.' + path;
  await inStep(w, 1, async scope => {
    const {owner, purchase} = scope, input = await w.input(purchase, 'session-begin');
    const refused = change => refusesAltered(w, scope, 'session-begin', change);
    // The saved purchase and the request hold the same wrong message or hash here, so only the rebuilt one can tell.
    const forgedText = operation => put(operation, at('buyerProofMessage'), 'other');
    const forgedHash = operation => {
      const {sessionBegin} = operation.state.protocol;
      sessionBegin.proofPayload.scopeHash = 'a'.repeat(64);
      sessionBegin.buyerProofMessage = 'dacs-session-begin:v1:' + canonicalize(sessionBegin.proofPayload);
    };
    for (const change of [forgedText, forgedHash]) await refused({saved: change, material: change});
    for (const [name, value] of [['buyer', OTHER_CLAIM], ['seller', OTHER_CLAIM], ['jobId', 'other'], ['listingPin', {...purchase.approval1.listingPin, version: 2}]]) {
      const change = operation => { for (const part of ['scope', 'proofPayload']) put(operation, at(`${part}.${name}`), value); rebuildSaved(operation); };
      for (const sides of [{material: change}, {saved: change}, {material: change, saved: change}]) await refused(sides);
    }
    for (const [path, value] of [['proofPayload.requestId', 'other'], ['proofPayload.expiresAt', NOW + 31 * MINUTE], ['scope.contextScopeHash', 'b'.repeat(64)]])
      for (const side of ['material', 'saved']) await refused({[side]: true, path: at(path), value});
    const expired = operation => { for (const part of ['scope', 'proofPayload']) put(operation, at(part + '.expiresAt'), NOW); rebuildSaved(operation); };
    await refused({material: expired, saved: expired});
    // Both sides agree and the message matches here, so only the exact shape of the kept request can refuse.
    const textExpiry = operation => {
      for (const part of ['scope', 'proofPayload']) put(operation, at(part + '.expiresAt'), String(NOW + 30 * MINUTE));
      rebuildSaved(operation);
    };
    const extraMember = operation => { put(operation, at('proofPayload.note'), 'extra'); rebuildSaved(operation); };
    for (const change of [textExpiry, extraMember]) await refused({material: change, saved: change});
    for (const [path, value] of [['requestId', 'other'], ['scope.agreementHash', 'a'.repeat(64)], ['scope.expiresAt', NOW + 31 * MINUTE]])
      await refused({material: true, saved: true, path: at(path), value});
    for (const change of [operation => put(operation, at('proofPayload.scopeHash'), 'a'.repeat(64)), operation => { delete operation.state.protocol.sessionBegin; },
      operation => put(operation, at('buyerProofMessage'), 'other')]) await refused({saved: change});
    const {message} = input.walletRequest, payload = message.slice(message.indexOf('{'));
    for (const prefix of ['dacs-session-begin:v2:', '']) await refuses(w, BAD_MATERIAL, () => w.sign(owner, {...input, walletRequest: {...input.walletRequest, message: prefix + payload}}));
    await refuses(w, BAD_MATERIAL, () => w.sign(owner, {...input, material: {proofPayload: {...input.material.proofPayload, note: 'extra'}}}));
    assert.deepEqual(w.intents(owner, purchase), []);
    const start = w.artifacts(), signature = await w.sign(owner, input), saved = w.effects().journal;
    assert.equal(await w.sign(owner, input), signature);
    assert.deepEqual([w.artifacts() - start, w.effects().journal, w.intents(owner, purchase)], [2, saved, ['1:session-begin']]);
  });
  await w.journal.withLock(async owner => {
    const purchase = w.add(makePurchase()), refused = code => refuses(w, code, () => w.step(owner, purchase, 1, assert.fail, {stages: []}));
    await refused('approval_binding_missing');
    await w.guard.recordApproval1(owner, purchase.approval1);
    w.now = purchase.approval1.expiresAt;
    await refused('approval_expired');
    w.reset();
    await w.guard.closeBinding(owner, {purchaseId: purchase.id, approval: 1});
    await refused('approval_binding_closed');
  });
});

row('the payment approval proof is signed once before the payment is bound, and only for its own purchase', async t => {
  const w = await createWorld(t), other = makePurchase();
  await w.journal.withLock(owner => w.prepare(owner, other));
  await inStep(w, 2, async ({owner, purchase, handle}) => {
    const {id} = purchase, input = await w.input(purchase, 'approval-proof'), foreign = await w.input(other, 'approval-proof');
    assert.throws(() => w.lane.egressAllowed({operationId: id, stage: 'payment'}), {code: 'purchase_reservation_unbound'});
    handle.stillCovers('payment');
    await refuses(w, BAD_MATERIAL, () => w.sign(owner, {...foreign, purchaseId: id, operationId: id}));
    await refuses(w, 'approval_binding_invalid', () => w.sign(owner, foreign));
    w.operations.set(id, other.operation);
    await refuses(w, BAD_MATERIAL, () => w.sign(owner, input));
    w.operations.set(id, purchase.operation);
    const renonced = structuredClone(purchase);
    renonced.approval2.challenge.nonce = 'another-nonce';
    await refuses(w, BAD_MATERIAL, async () => w.sign(owner, await w.input(renonced, 'approval-proof')));
    const start = w.artifacts();
    await w.sign(owner, input);
    assert.equal(w.artifacts(), start + 1);
    for (const phase of PHASES) await refuses(w, 'approval_write_unclaimed', () => w.guard.finalCheck({phase}));
  });
  const sign = async (owner, purchase) => w.sign(owner, await w.input(purchase, 'approval-proof'));
  // Another purchase's registration, no registration, the wrong stage or an unreserved purchase never stands in for this one's.
  await w.journal.withLock(async owner => {
    const purchase = makePurchase(), foreign = w.lane.registerStep(owner, {purchaseId: other.id, operationId: other.id, stages: ['payment']});
    await w.prepare(owner, purchase);
    for (const step of [{stages: [], stillCovers: foreign.stillCovers}, {stages: []}, {stages: ['anchor']}, {stillCovers: undefined}])
      await refuses(w, UNCOVERED, () => w.step(owner, purchase, 2, () => sign(owner, purchase), step));
    foreign.release();
    const unreserved = makePurchase(), {id} = unreserved;
    await w.prepare(owner, unreserved, {reserve: false});
    const borrowed = w.lane.registerStep(owner, {purchaseId: other.id, operationId: id, stages: ['payment']});
    await refuses(w, UNCOVERED, () => w.step(owner, unreserved, 2, () => sign(owner, unreserved), {stages: [], stillCovers: borrowed.stillCovers}));
    borrowed.release();
    // A released registration does not count again when another one covers the same payment.
    await w.step(owner, purchase, 2, async handle => {
      handle.release();
      const again = w.lane.registerStep(owner, {purchaseId: purchase.id, operationId: purchase.id, stages: ['payment']});
      await refuses(w, UNCOVERED, () => sign(owner, purchase));
      again.release();
    });
  });
  // The exception is for this proof only: every other message still needs its stage bound.
  for (const kind of START_KINDS) await inStep(w, 1, async ({owner, purchase}) => {
    const input = await w.input(purchase, kind);
    await refuses(w, 'purchase_reservation_unbound', () => w.sign(owner, input));
  }, {stages: ['payment']});
});

/** Change the challenge or the approval of one proof, rebuild its message to match, and require a refusal. */
async function refusesProof(t, changes) {
  const w = await createWorld(t);
  for (const change of changes) {
    const purchase = makePurchase();
    change(purchase);
    await inStep(w, 2, async ({owner}) => {
      const input = await w.input(purchase, 'approval-proof');
      await refuses(w, BAD_MATERIAL, () => w.sign(owner, input));
      assert.deepEqual(w.intents(owner, purchase), []);
    }, {purchase});
  }
  await inStep(w, 2, async ({owner, purchase}) => {
    for (const change of changes) {
      const offered = structuredClone(purchase);
      change(offered);
      const input = await w.input(offered, 'approval-proof');
      if (canonicalize(offered.approval2.challenge) !== canonicalize(purchase.approval2.challenge))
        await refuses(w, BAD_MATERIAL, () => w.sign(owner, input));
    }
  });
}
const shown = (name, value) => ({approval2}) => { approval2.challenge.binding[name] = value; };

row('an approval proof with a changed amount is refused with no signature', t => refusesProof(t, [
  shown('amount-os', String(2n * DEM)), shown('amount', '2 DEM'),
  ({approval1, approval2}) => { approval1.agreement.priceOs = approval2.priceOs = approval2.challenge.binding['amount-os'] = String(2n * DEM); },
]));

row('an approval proof with a changed seller is refused with no signature', t => refusesProof(t, [
  shown('seller', OTHER_CLAIM), shown('payee', OTHER_PAYEE), shown('operation', 'other'),
  ({approval1: {listingPin}, approval2}) => { approval2.challenge.binding.listing = `${listingPin.listingId}@v${listingPin.version + 1}`; },
  shown('listing-hash', 'a'.repeat(64)), shown('terms-hash', 'a'.repeat(64)),
  ({approval2}) => { approval2.challenge.purpose = 'other'; }, ({approval2}) => { approval2.challenge.address = OTHER_PAYEE; },
  ({approval2}) => { approval2.challenge.expiresAt = new Date(NOW).toISOString(); },
  ({approval1, approval2}) => { approval1.seller = approval2.seller = approval2.challenge.binding.seller = OTHER_CLAIM; },
  ({approval1, approval2}) => { approval1.agreement.payee = approval2.payee = approval2.challenge.binding.payee = OTHER_PAYEE; },
]));

row('a second use of an approval proof is refused with no signature', async t => {
  const w = await createWorld(t), purchase = makePurchase();
  const input = await w.input(purchase, 'approval-proof'), start = w.artifacts(), sign = owner => w.sign(owner, input);
  const fresh = structuredClone(purchase);
  fresh.approval2.challenge.nonce = 'another-nonce';
  const other = await w.input(fresh, 'approval-proof'), malformed = {...input, material: {}};
  await inStep(w, 2, async ({owner}) => {
    await w.guard.expect(owner, input);
    const {message} = input.walletRequest;
    // Two wallet requests wait together. The second observes the network after the first, finds the use saved and never reaches the key.
    const ask = () => w.session.wallet.request({method: 'sign', params: [message]});
    const answers = await Promise.allSettled([ask(), ask()]);
    assert.equal(answers.filter(({status, value}) => status === 'fulfilled' && value.success === true).length, 1);
    assert.equal(w.refusal.code, CONFLICT);
    assert.equal(w.artifacts(), start + 1, 'the key signs once');
    await refuses(w, SPENT, () => w.request(message));
    for (const repeat of [input, other, malformed]) await refuses(w, SPENT, () => w.guard.expect(owner, repeat));
  }, {purchase});
  const again = {purchase: makePurchase()}, proof = await w.input(again.purchase, 'approval-proof');
  await inStep(w, 2, async ({owner}) => { await w.sign(owner, proof); await refuses(w, SPENT, () => w.sign(owner, proof)); }, again);
  assert.equal(w.artifacts(), start + 2);
  for (let round = 0; round < 2; round++) {
    await w.journal.withLock(owner => w.step(owner, purchase, 2, () => refuses(w, SPENT, () => sign(owner))));
    await w.reopen();
  }
});

row('held purchase entry refuses every request class before keystore read with zero artifact and RPC key signatures and zero dispatches', async t => {
  const w = await createWorld(t, {wallet: false}), held = 'funded_purchase_unavailable', purchase = w.add(makePurchase()), {id} = purchase;
  fs.rmSync(w.dir + '/budget', {recursive: true, force: true});
  const renewal = await w.renewal(purchase), {payload, message} = renewal;
  const binding = {round: 1, operationId: id, sessionPublicKey: payload.sessionPublicKey, messageSha256: sha256Hex(message),
    listingPin: payload.listingPin, seller: payload.seller, jobId: payload.jobId, expiresAt: renewal.expiresAt};
  await w.journal.withLock(async owner => {
    const write = transition => w.journal.updateApprovals(owner, transition);
    await write(section => addBinding(section, {purchaseId: id, approval: 1, binding: purchase.approval1}));
    await write(section => addBinding(section, {purchaseId: id, approval: 2, binding: purchase.approval2}));
    await write(section => replaceReapprovalRound(section, {purchaseId: id, binding}));
    const start = {purchaseId: id, operationId: id, deadlineAt: NOW + 1000}, calls = [() => w.guard.recordReapproval(owner, renewal)];
    for (const kind of MESSAGE_KINDS) {
      const input = await w.input(purchase, kind), {approval} = input;
      calls.push(() => w.guard.expect(owner, input), () => w.approve(input.walletRequest), () => w.guard.beginStep(owner, {...start, approval}),
        () => w.guard['recordApproval' + approval](owner, purchase['approval' + approval]));
      await write(section => addIntent(section, {purchaseId: id, slot: `${approval}:${kind}`,
        kept: keptRequest({slot: `${approval}:${kind}`, request: input.walletRequest, material: input.material})}));
    }
    for (const approval of [1, 2, 'R']) calls.push(() => w.guard.beginStep(owner, {...start, approval}),
      async () => { w.guard.requireOpenApproval({purchaseId: id, approval}); await w.openWallet(); });
    for (const phase of PHASES) calls.push(() => w.guard.finalCheck({phase}));
    for (const [kind, approval] of [['anchor-create', 1], ['payment', 2]]) {
      const input = {purchaseId: id, operationId: id, approval, kind};
      calls.push(() => w.record(owner, {...input, content: {}, material: {}, originalRequest: {}}),
        () => w.refresh(owner, {...input, content: {}, material: {}, originalRequest: {}}), () => w.claim(owner, input));
    }
    // A request the wallet makes to authenticate itself to the node, and a paid one.
    calls.push(() => w.approve({method: 'sign', address: BUYER_ADDRESS, message: 'a'.repeat(64)}), () => w.approve({method: 'sendTransaction', address: BUYER_ADDRESS, content: {}}));
    for (const call of calls) await refuses(w, held, call);
  });
  // Saved records can still be read and closed while purchases are held.
  assert.equal((await w.guard.retained({purchaseId: id, approval: 1, kind: 'delegation'})).slot, '1:delegation');
  await w.journal.withLock(async owner => assert.ok((await w.guard.closeBinding(owner, {purchaseId: id, approval: 1})).revision > 0));
  const {artifactSignatures, transactionSignatures, rpcSignatures, dispatches} = w.effects();
  assert.deepEqual({artifactSignatures, transactionSignatures, rpcSignatures, dispatches},
    {artifactSignatures: 0, transactionSignatures: 0, rpcSignatures: 0, dispatches: 0});
}, 'held');

const BAD_RECORD = 'approval_intent_invalid', ISSUED = 'approval_write_issued', UNCLAIMED = 'approval_write_unclaimed';
const UNBOUND = 'purchase_reservation_unbound', NOT_ALLOWED = 'purchase_payee_not_allowed', WRONG_SCOPE = 'approval_binding_invalid';
const slotOf = ({approval, kind}) => `${approval}:${kind}`;
const savedSlots = (w, {purchaseId}) => JSON.parse(fs.readFileSync(w.journalFile, 'utf8')).useIntents?.[purchaseId] ?? {};
/** What the journal file says about one paid write: its slot, its purchase entry, the purchase being paid and the revision. */
function marks(document, {purchaseId, approval, kind}) {
  const {revision, active, entries, useIntents} = document;
  return {revision, active, entry: entries[purchaseId]?.payment ?? null, slot: useIntents?.[purchaseId]?.[slotOf({approval, kind})]?.writeState ?? null};
}
const savedMarks = (w, input) => marks(JSON.parse(fs.readFileSync(w.journalFile, 'utf8')), input);
/** A copy of one previewed write after `change`, which also gets its details. */
function altered(shown, change) {
  const copy = structuredClone(shown);
  change(copy, copy.content.content);
  return copy;
}
const without = (value, names) => Object.fromEntries(Object.entries(value).filter(([name]) => !names.includes(name)));
/** What a closed or archived slot keeps of a saved one. */
const withoutBodies = saved => without(saved, ['request', 'originalRequest', 'material']);
/** The transaction inside the unsigned request. */
const transactionOf = ({approval, originalRequest: {params: [request]}}) => (approval === 2 ? request : request.transaction).content;
/** Change whole-DEM parts of a shown debit and make its total and its text agree again. */
const priced = parts => ({content}, {debit}) => {
  const {totalDem} = debit;
  Object.assign(debit, parts);
  const total = Object.values(without(debit, ['note', 'totalDem', 'totalOs'])).reduce((sum, part) => sum + Number(part), 0);
  Object.assign(debit, {totalDem: String(total), totalOs: String(BigInt(total) * DEM)});
  content.purpose = content.purpose.replace(`Total debit ${totalDem} DEM`, `Total debit ${total} DEM`);
};
/** Raise one part of a shown debit, and its total with it, by one OS, the smallest amount there is. */
const oneOsMore = name => ({content}, {debit}) => {
  const {totalDem} = debit;
  Object.assign(debit, {[name]: `${debit[name]}.000000001`, totalDem: `${totalDem}.000000001`, totalOs: String(BigInt(debit.totalOs) + 1n)});
  content.purpose = content.purpose.replace(`Total debit ${totalDem} DEM`, `Total debit ${debit.totalDem} DEM`);
};
/** Name this fee limit in the record and in the preview. */
const limitedTo = feeCeilingOs => (copy, details) => { details.feeCeilingOs = copy.material.feeCeilingOs = feeCeilingOs; };
const paidCopy = {
  nonce: (shown, details) => { for (const place of [details, transactionOf(shown)]) place.nonce = 2; details.observedNonce = 2; },
  receiver(shown, details) {
    transactionOf(shown).to = details.to = OTHER_PAYEE;
    if (shown.approval === 1) return;
    transactionOf(shown).data[1].args[0] = shown.material.transactionSummary.to = OTHER_PAYEE;
  },
  amount(shown, details) {
    transactionOf(shown).amount = details.amountOs = '2';
    if (shown.approval === 1) return;
    transactionOf(shown).data[1].args[1] = shown.material.transactionSummary.amountOs = '2';
  },
  network: (shown, details) => { details.networkBinding.endpoint = 'https://other.example.invalid/'; },
};
/** Another receiver or amount: a CREATE may have neither, and a payment must have the approved ones. */
const movesOther = kind => kind === 'payment' ? BAD_MATERIAL : BAD_RECORD;

const SAVES = ['record', 'refresh', 'claim'];
/** Bring one save of a paid write to the point where it would succeed. */
async function readySave(w, owner, input, save) {
  if (save === 'record') {
    const shown = w.decide(await w.preview(input));
    return () => w.record(owner, shown);
  }
  if (save === 'claim') {
    const {shown} = await w.runPaid(owner, input, 'permit');
    return () => w.claim(owner, shown);
  }
  await w.runPaid(owner, input, 'record');
  w.node({height: 2, networkFee: 2});
  const shown = w.decide(await w.preview(input));
  return () => w.refresh(owner, shown);
}
/**
 * Bring each save of both paid writes to that point, each for a new purchase in its own step, and hand it to `work` with its faults.
 * Only the first two saves can be tried again after a fault, so each claim gets one.
 */
async function everySave(t, work, {world, expiresAt, faults = [], ...step} = {}) {
  for (const kind of PAID_KINDS) {
    const w = await createWorld(t, world);
    for (const save of SAVES) for (const group of save === 'claim' && faults.length ? faults.map(fault => [fault]) : [faults]) {
      await paidStep(w, kind, async scope => work({...scope, save, faults: group, attempt: await readySave(w, scope.owner, scope.input, save)}),
        {purchase: makePurchase({expiresAt}), ...step});
      w.reset();
    }
  }
}
/** Require each `[code, fault]` to stop every save. Whatever was saved, nothing can be sent afterwards in that step. */
const savesRefuse = (t, faults, {journal, ...options} = {}) => everySave(t, async scope => {
  const {w, owner, input, save, attempt} = scope, {purchaseId, approval, kind, operationId} = input, before = savedMarks(w, input);
  for (const [code, fault] of scope.faults) {
    await fault(scope);
    // A fault that moves the clock to another day would change what counts as spent today.
    await refuses(w, code, async () => { try { return await attempt(); } finally { w.now = NOW; } }, {journal});
    if (journal !== false) assert.deepEqual(savedMarks(w, input), before);
    w.reset();
  }
  if (journal === false) await refuses(w, save === 'claim' ? ISSUED : SPENT, () => w.claim(owner, {purchaseId, approval, kind, operationId}));
  await refusesPhases(w, UNCLAIMED);
}, {...options, faults});
/**
 * The final check refuses every phase with `code`. For the claimed `input` of an order record, a phase that its saved state does not allow may
 * be refused for that instead, and while no request of it has started, none can start either.
 */
const refusesPhases = async (w, code, input) => {
  const state = input && input.kind !== 'payment' ? savedMarks(w, input).slot : null;
  for (const phase of PHASES) {
    const check = () => w.guard.finalCheck({phase}), isAllowed = !state || (phase === 'sign') === (state === 'claimed');
    await refuses(w, isAllowed || await codeOf(check) !== UNCLAIMED ? code : UNCLAIMED, check);
    if (state === 'claimed' && phase !== 'sign') await refuses(w, code, () => w.guard.startSending({phase}));
  }
};
const codeOf = async call => { try { await call(); return null; } catch (error) { return error.code; } };
/** Claim a write for each `[kind, phase]`, stop its send at that phase with `change`, and require the same refusal of every other phase. */
async function stopsSends(t, code, change, places, purchase, step) {
  for (const [kind, phase] of places) await paidStep(await createWorld(t), kind, async scope => {
    const {w, owner, input} = scope;
    await stopsAt(w, await w.runPaid(owner, input), phase, code, async () => {
      await change({...scope, phase});
      await refusesPhases(w, code, input);
    });
  }, {purchase: makePurchase(purchase), ...step});
}
const EVERY_PAYMENT_PHASE = PHASES.map(phase => ['payment', phase]);

row('the same recorded Approval 1 authorizes exactly one anchor CREATE, rebuilt from its material and bound to the approved terms', async t => {
  const w = await createWorld(t), late = makePurchase(), deadlineAt = NOW + 61 * MINUTE;
  put(late.operation, 'state.protocol.planned.plan.draft.terms.deadline', deadlineAt);
  rebuildSaved(late.operation);
  late.approval1.agreement.deadlineAt = deadlineAt;
  let lateCreate;
  await paidStep(w, 'anchor-create', async ({input}) => { lateCreate = w.decide(await w.preview(input)); }, {purchase: late});
  await paidStep(w, 'anchor-create', async ({owner, purchase, input}) => {
    const {id, operation} = purchase, shown = w.decide(await w.preview(input)), plan = 'state.protocol.planned.plan.draft.';
    for (const [path, value] of [['terms.price.amount', '2'], ['terms.payoutBindings.0.payeeAddress', OTHER_PAYEE], ['terms.deadline', NOW + 61 * MINUTE],
      ['listingRef.version', 2], ['parties.1.primaryClaim', OTHER_CLAIM], ['jobId', '01K7FZ8Q9W3V5T2R1N0M8K6J4J'], ['generatedAt', NOW + 1]]) {
      const other = structuredClone(operation);
      put(other, plan + path, value);
      w.operations.set(id, rebuildSaved(other));
      await refuses(w, BAD_MATERIAL, () => w.record(owner, shown));
    }
    const damaged = structuredClone(operation);
    damaged.state.protocol.planned.plan.agreementHash = 'a'.repeat(64);
    for (const other of [undefined, {...operation, id: newPurchaseId()}, damaged]) {
      w.operations.set(id, other);
      await refuses(w, BAD_MATERIAL, () => w.record(owner, shown));
    }
    // This CREATE matches the saved Agreement exactly, but neither has the deadline of Approval 1.
    const changed = structuredClone(operation);
    changed.state.protocol.planned = structuredClone(late.operation.state.protocol.planned);
    w.operations.set(id, changed);
    await refuses(w, BAD_MATERIAL, () => w.record(owner, {...lateCreate, purchaseId: id, operationId: id}));
    w.operations.set(id, operation);
    const run = await w.runPaid(owner, input);
    await sendsOnce(w, run);
    await refuses(w, SPENT, () => w.record(owner, run.shown));
    await refuses(w, ISSUED, () => w.claim(owner, run.shown));
    assert.deepEqual(w.intents(owner, purchase).filter(slot => slot !== '1:agreement-signature'), ['1:anchor-create']);
  });
});

row('a CREATE whose material does not rebuild its exact payload is refused with no signature, and a larger valid one is signed once', async t => {
  const w = await createWorld(t);
  await paidStep(w, 'anchor-create', async ({owner, input}) => {
    const preview = await w.preview(input), shown = w.decide(preview), everywhere = change => (copy, details) => {
      const create = transactionOf(copy).data[1];
      for (const target of [create, copy.material.createPreimage]) change(target);
      Object.assign(details, {exactCreate: canonicalize(create), exactStorageBytes: canonicalize(create.data)});
    };
    for (const change of [
      ({material}) => { material.createPreimage.data.generatedAt++; }, copy => { transactionOf(copy).data[1].data.generatedAt++; },
      everywhere(create => { create.data.generatedAt++; }), everywhere(create => { create.data.signatures.reverse(); }),
      everywhere(create => { create.programName += 'x'; }), everywhere(create => { create.acl = {mode: 'private'}; }),
      everywhere(create => { create.metadata.networkBinding.endpoint = 'https://other.example.invalid/'; }),
      (copy, details) => { delete details.contentHashProfile; }, (copy, details) => { details.contentHashProfile = 'other'; },
      (copy, details) => { details.exactCreate = details.exactCreate.replace('Agreement', 'agreement'); }, (copy, details) => { details.exactCreate = 'other'; },
      (copy, details) => { details.exactStorageBytes = '{}'; }, (copy, details) => { details.storageBytes++; },
      (copy, details) => { details.envelopeHash = copy.originalRequest.params[0].envelopeHash = 'a'.repeat(64); },
      (copy, details) => { details.owner = copy.originalRequest.params[0].owner = OTHER_CLAIM; }, (copy, details) => { details.wallet = OTHER_PAYEE; },
      (copy, details) => { details.networkBinding.pinVersion = 'other'; }, (copy, details) => { details.chainIdentity = 'a'.repeat(64); },
    ]) await refuses(w, BAD_MATERIAL, () => w.record(owner, altered(shown, change)));
    // A CREATE that also moves money, or goes to another address, is another transaction than the one shown.
    for (const change of [{amount: 1}, {amount: '0'}, {to: OTHER_PAYEE}, {chainIdentity: 'a'.repeat(64)}, {network: 'other'}])
      await refuses(w, BAD_RECORD, () => w.record(owner, altered(shown, copy => { Object.assign(transactionOf(copy), change); })));
    await w.record(owner, shown);
    const permit = await w.permit(preview);
    await w.claim(owner, shown);
    await sendsOnce(w, {shown, permit});
  });
  const large = await createWorld(t);
  await paidStep(large, 'anchor-create', async ({owner, input}) => {
    const run = await large.runPaid(owner, input), {storageBytes, debit} = run.shown.content.content;
    assert.ok(storageBytes > 10_240 && storageBytes <= 20_480, String(storageBytes));
    assert.equal(debit.storageFeeDem, '2');
    await sendsOnce(large, run);
  }, {purchase: makePurchase({padding: 5_000})});
});

row('an anchor CREATE whose own hashes agree but differ from the saved Agreement is refused before any write', async t => {
  const w = await createWorld(t);
  let other;
  await paidStep(w, 'anchor-create', async ({input}) => { other = w.decide(await w.preview(input)); }, {purchase: makePurchase({padding: 1})});
  await paidStep(w, 'anchor-create', async ({owner, purchase, input}) => {
    const {contentHash} = other.content.content, {agreementHash} = purchase.operation.state.protocol.planned.plan;
    assert.equal(other.material.createPreimage.metadata.contentHash, contentHash);
    assert.notEqual(contentHash, agreementHash);
    await refuses(w, BAD_MATERIAL, () => w.record(owner, {...other, purchaseId: purchase.id, operationId: purchase.id}));
    assert.equal(savedMarks(w, input).slot, null);
    assert.equal(w.permits, 0);
    await w.runPaid(owner, input);
  });
});

async function checkLoginRefusals({w, input}, check) {
  const start = w.effects(), refused = async (code, call) => {
    const permit = await w.permit(await w.preview(input)), answer = await call(permit).catch(error => ({success: false, error}));
    assert.deepEqual([answer.success, answer.error?.code], [false, code]);
    assert.deepEqual(w.logins, []);
  };
  const noPass = permit => w.session.wallet.request(input.originalRequest, {paidApproval: permit});
  const closedPass = async permit => {
    const fence = await w.owner.acquireConnectionFence();
    const pass = w.session.effectPass({fence, deadline: w.now + 10_000, refreshAuthority: async () => {}, finalStop: () => {},
      synchronousChecks: [w.guard.finalCheck], feeCeilingOs: input.material.feeCeilingOs});
    await fence.release();
    return w.session.runInEffectPass(pass, () => w.session.wallet.request(input.originalRequest, {paidApproval: permit}));
  };
  await check({refused, noPass, closedPass});
  // The SDK signs raw hashes of its own before its gate. It sends none of them, and no message or transaction is signed.
  assert.deepEqual({...w.effects(), permits: null, rpcSignatures: null}, {...start, permits: null, rpcSignatures: null});
}

async function checkPaidLogin(step, checkPasses = true) {
  const {w, owner, purchase, kind, input} = step;
  const other = await w.paidInput(owner, purchase, PAID_KINDS.find(name => name !== kind));
  const run = await w.runPaid(owner, input);
  await checkLoginRefusals(step, async ({refused, noPass, closedPass}) => {
    await refused('paid_approval_mismatch', permit => w.send(other.originalRequest, permit, input.material.feeCeilingOs));
    // For anchor-create the SDK closes the durable CREATE key row when a pass refusal runs after admitEntry.
    if (checkPasses && kind !== 'anchor-create') {
      await refused('effect_pass_required', noPass);
      await refused('effect_pass_invalid', closedPass);
    }
  });
  await sendsOnce(w, run);
  const saved = fs.readFileSync(w.journalFile, 'utf8');
  assert.ok(w.logins.length > 0);
  for (const {headers} of w.logins) assert.ok(!saved.includes(headers.signature));
  assert.deepEqual(w.intents(owner, purchase).filter(slot => !slot.endsWith('agreement-signature')), [slotOf(input)]);
}

async function checkLoginText(t) {
  const w = await createWorld(t);
  for (const approval of [1, 2]) await inStep(w, approval, async ({owner, purchase}) => {
    for (const text of ['a'.repeat(64), 'buyer-text: other']) await refuses(w, BAD_MATERIAL, () => w.request(text));
    await refuses(w, UNKNOWN, () => w.approve({method: 'signBytes', address: BUYER_ADDRESS, message: 'a'.repeat(64)}));
    assert.deepEqual(w.intents(owner, purchase), []);
  });
}

row('a node login for another request, a closed pass, no pass or any text is refused with no signature, and none is ever saved', async t => {
  await everyPaid(t, checkPaidLogin);
  // Each pass refusal for anchor-create runs in its own world because the SDK closes its CREATE key row on refusal.
  for (const [code, pick] of [['effect_pass_required', x => x.noPass], ['effect_pass_invalid', x => x.closedPass]]) {
    await paidStep(await createWorld(t), 'anchor-create', async step => {
      await step.w.runPaid(step.owner, step.input);
      await checkLoginRefusals(step, checks => checks.refused(code, pick(checks)));
    });
  }
  await checkLoginText(t);
});

row('a closed pass refuses an order login on its own', async t => {
  await paidStep(await createWorld(t), 'anchor-create', async step => {
    await step.w.runPaid(step.owner, step.input);
    await checkLoginRefusals(step, ({refused, closedPass}) => refused('effect_pass_invalid', closedPass));
  });
});

row('one permitted order follows a login for a different request and stores no login signature', async t => {
  await paidStep(await createWorld(t), 'anchor-create', step => checkPaidLogin(step, false));
});

row('one permitted payment follows refused logins and stores no login signature', async t => {
  await paidStep(await createWorld(t), 'payment', checkPaidLogin);
});

row('both approval steps refuse arbitrary login text', checkLoginText);

row('a claimed write whose approval expires during its send makes no later node login, signature or send', async t => {
  const expiresAt = NOW + 5_000;
  await stopsSends(t, 'approval_expired', ({w}) => { w.now = expiresAt; }, [['anchor-create', 'confirmTx'], ['payment', 'broadcastTx']], {expiresAt});
  await everyPaid(t, async ({w, owner, input, kind}) => {
    const run = await w.runPaid(owner, input);
    w.now = expiresAt - (kind === 'payment' ? 1001 : 1);
    await sendsOnce(w, run);
  }, () => ({purchase: makePurchase({expiresAt})}));
});

row('approval expiry crossed during the save of a paid write, of its fresh preview, of its claim or of the reservation signs and sends nothing, and a save that does not read back at its own revision is refused', async t => {
  const expiresAt = NOW + MINUTE;
  await savesRefuse(t, [['approval_expired', ({w}) => { w.onUpdate = () => { w.now = expiresAt; }; }]], {expiresAt, deadlineAt: LATE, journal: false});
  await savesRefuse(t, [[CONFLICT, ({w, owner}) => { w.onUpdate = () => { w.onUpdate = null; return writeElsewhere(w, owner); }; }]], {journal: false});
  const {state, fsImpl} = failingFs(), w = await createWorld(t, {fsImpl});
  for (const kind of PAID_KINDS) await w.journal.withLock(async owner => {
    const purchase = makePurchase({expiresAt}), {id} = purchase, approval = kind === 'payment' ? 2 : 1, stage = kind === 'payment' ? 'payment' : 'anchor';
    await w.prepare(owner, purchase, {reserve: false});
    const shown = w.decide(await w.preview(await w.paidInput(owner, purchase, kind)));
    await w.step(owner, purchase, approval, async () => {
      state.onSync = () => { w.now = expiresAt; };
      await w.prepare(owner, purchase, {approvals: []});
      state.onSync = null;
      if (kind === 'payment') await w.bindPayment(owner, purchase);
      const handle = w.lane.registerStep(owner, {purchaseId: id, operationId: id, stages: [stage]});
      await refuses(w, 'approval_expired', () => w.record(owner, shown));
      handle.release();
    }, {stages: [], deadlineAt: LATE});
    assert.deepEqual(w.intents(owner, purchase), []);
    w.reset();
  });
});

row('approval expiry crossed while the binder is awaited signs and sends no paid write', t =>
  savesRefuse(t, [['approval_expired', ({w}) => { w.onFence = () => { w.now = NOW + 6; }; }]], {expiresAt: NOW + 5, deadlineAt: NOW + 1000}));

row('the monotonic clock passing the pass deadline during the save of a paid write or its claim signs and sends nothing', t =>
  savesRefuse(t, [['unavailable', ({w}) => { w.onUpdate = () => { Object.assign(w, {now: NOW + 5_000, elapsed: 10_000}); }; }]], {journal: false}));

row('a binder fence answer after the remaining deadline signs and sends no paid write', t => savesRefuse(t, [
  ['unavailable', ({w}) => { w.onFence = () => { Object.assign(w, {now: NOW + 5_000, elapsed: 10_000}); }; }],
  ['unavailable', ({w}) => { Object.assign(w, {now: NOW + 9_995, elapsed: 9_995, onFence: () => new Promise(() => {})}); }],
]));

row('a message and both paid writes are signed inside the step deadline although the network answers slowly', async t => {
  // A timer cut to one millisecond would end the step before this answer.
  const answerSlowly = w => { w.onFence = () => new Promise(resolve => setTimeout(() => { w.now += 50; w.elapsed += 50; resolve(); }, 50)); };
  const w = await createWorld(t);
  await everyKind(w, async ({sign}) => { answerSlowly(w); await sign(); });
  await everyPaid(t, async ({w: world, owner, input}) => {
    answerSlowly(world);
    await sendsOnce(world, await world.runPaid(owner, input));
  });
});

/**
 * Open steps that end five seconds after NOW, move their clocks with `change` and require that no message and no paid write is signed
 * or sent. The wallet's own pass lasts ten seconds, so only the guard can refuse here.
 */
async function endsStep(t, change) {
  const step = {deadlineAt: NOW + 5_000}, w = await createWorld(t), places = PAID_KINDS.flatMap(kind => [[kind, 'sign'], [kind, 'broadcastTx']]);
  await everyKind(w, async ({owner, purchase, input}) => {
    const ask = () => w.request(input.walletRequest.message);
    await w.guard.expect(owner, input);
    change(w);
    for (const call of [ask, () => w.guard.expect(owner, input)]) await refuses(w, 'unavailable', call);
    w.reset();
    w.onFence = () => change(w);
    await refuses(w, 'unavailable', ask);
    assert.deepEqual(w.intents(owner, purchase), []);
  }, () => step);
  await savesRefuse(t, [['unavailable', ({w: world}) => change(world)], ['unavailable', ({w: world}) => { world.onFence = () => change(world); }]], step);
  await stopsSends(t, 'unavailable', ({w: world}) => change(world), places, undefined, step);
}

row('after the step deadline no message and no paid write is signed or sent', t => endsStep(t, w => { w.now = NOW + 5_000; w.elapsed = 5_000; }));

// In these two the clocks are five seconds apart, which a correction may leave, so only the clock that ran out ends the step.
row('a calendar clock set back during a step does not lengthen the step', t => endsStep(t, w => { w.now = NOW; w.elapsed = 5_000; }));

row('a calendar clock that jumps past the step deadline ends the step although the counter stands still', t => endsStep(t, w => { w.now = NOW + 5_000; }));

/** How far a sleep and a clock set back by another amount leave the calendar from the counter, which stood still. Both are in time for a step of ten seconds. */
const GAPS = [6_000, -6_000];

row('a sleep whose clock was set back by another amount signs and sends nothing at any paid step', async t => {
  const places = PAID_KINDS.flatMap(kind => PHASES.map(phase => [kind, phase]));
  for (const gap of GAPS) await stopsSends(t, 'unavailable', ({w, input, kind, phase}) => {
    assert.equal(savedMarks(w, input).slot, phase === 'broadcastTx' ? 'issued' : claimedAs(kind));
    w.now = NOW + gap;
  }, places);
});

row('a sleep whose clock was set back by another amount during a wait saves and signs nothing', async t => {
  for (const gap of GAPS) {
    const sleep = w => { w.onFence = () => { w.now = NOW + gap; }; };
    await savesRefuse(t, [['unavailable', ({w}) => sleep(w)]]);
    const w = await createWorld(t);
    await everyKind(w, async ({owner, purchase, sign}) => {
      sleep(w);
      await refuses(w, 'unavailable', sign);
      assert.deepEqual(w.intents(owner, purchase), []);
    });
  }
});

row('a gap between the clocks that opens during a save stops the step after it, and nothing is signed or sent', async t => {
  for (const gap of GAPS) {
    const sleep = w => { w.onUpdate = () => { w.now = NOW + gap; }; };
    await everySave(t, async ({w, kind, input, save, attempt}) => {
      sleep(w);
      await refuses(w, 'unavailable', attempt, {journal: false});
      assert.equal(savedMarks(w, input).slot, save === 'claim' ? claimedAs(kind) : 'approved');
      await refusesPhases(w, UNCLAIMED);
    });
    const w = await createWorld(t);
    await everyKind(w, async ({sign}) => {
      sleep(w);
      await refuses(w, 'unavailable', sign, {journal: false});
    });
  }
});

row('a clock correction of five seconds goes through and one millisecond more does not', async t => {
  for (const direction of [1, -1]) await everyPaid(t, async ({w, owner, input}) => {
    const run = await w.runPaid(owner, input);
    w.now = NOW + direction * 5_000;
    await sendsOnce(w, run);
  });
  for (const direction of [1, -1])
    await stopsSends(t, 'unavailable', ({w}) => { w.now = NOW + direction * 5_001; }, PAID_KINDS.map(kind => [kind, 'sign']));
});

row('a step refused because its clocks moved apart stays refused when they come together again', async t => {
  for (const gap of GAPS) await stopsSends(t, 'unavailable', async ({w, input}) => {
    w.now = NOW + gap;
    await refusesPhases(w, 'unavailable', input);
    // The same refusals follow, and the wallet's own check gets one too.
    w.now = NOW;
  }, [['anchor-create', 'broadcastTx'], ['payment', 'confirmTx']]);
  const w = await createWorld(t), purchase = makePurchase(), input = await w.input(purchase, 'delegation');
  await inStep(w, 1, async ({owner}) => {
    const ask = () => w.request(input.walletRequest.message);
    await w.guard.expect(owner, input);
    w.now = NOW + 6_000;
    await refuses(w, 'unavailable', ask);
    w.now = NOW;
    for (const call of [ask, () => w.guard.expect(owner, input)]) await refuses(w, 'unavailable', call);
  }, {purchase});
  // A new step under the same approval has its own clocks.
  await w.journal.withLock(owner => w.step(owner, purchase, 1, () => w.sign(owner, input)));
});

row('a step refuses when a clock cannot be read or the monotonic counter runs backwards, and stays refused afterwards', async t => {
  const broken = [null, undefined, NaN, Infinity, -Infinity, '0', false, -1, () => { throw new Error('clock_unreadable'); }];
  const valueOf = reading => typeof reading === 'function' ? reading() : reading;
  let readNow = () => w.now, readSteady = () => w.elapsed;
  const w = await createWorld(t, {ports: {clock: {now: () => readNow()}, monotonic: () => readSteady()}});
  const purchase = makePurchase();
  await w.journal.withLock(async owner => {
    await w.prepare(owner, purchase);
    await w.guard.recordReapproval(owner, await w.renewal(purchase));
    for (const bad of broken) {
      readNow = () => valueOf(bad);
      for (const approval of [1, 2, 'R']) await refuses(w, 'approval_expired', () => w.guard.requireOpenApproval({purchaseId: purchase.id, approval}, owner));
      await refuses(w, 'approval_expired', () => w.step(owner, purchase, 1, assert.fail));
      readNow = () => w.now;
      readSteady = () => valueOf(bad);
      await refuses(w, 'unavailable', () => w.step(owner, purchase, 1, assert.fail));
      readSteady = () => w.elapsed;
    }
  });
  for (const which of ['wall', 'steady']) for (const bad of [null, NaN, Infinity, -1, () => { throw new Error('clock_unreadable'); }]) {
    const p = makePurchase(), msg = await w.input(p, 'delegation');
    await inStep(w, 1, async ({owner}) => {
      await w.guard.expect(owner, msg);
      if (which === 'wall') readNow = () => valueOf(bad); else readSteady = () => valueOf(bad);
      await refuses(w, 'unavailable', () => w.request(msg.walletRequest.message));
      readNow = () => w.now; readSteady = () => w.elapsed;
      // Once a clock read failed in the step, the step stays refused after the clock recovers.
      await refuses(w, 'unavailable', () => w.request(msg.walletRequest.message));
    }, {purchase: p});
  }
  // A counter that reads normally in timeLeft and then fails in checkClocks still refuses and marks the step.
  for (const bad of [null, () => { throw new Error('clock_unreadable'); }]) {
    const p = makePurchase(), msg = await w.input(p, 'delegation');
    await inStep(w, 1, async ({owner}) => {
      await w.guard.expect(owner, msg);
      let calls = 0;
      readSteady = () => (++calls === 2 ? valueOf(bad) : w.elapsed);
      await refuses(w, 'unavailable', () => w.request(msg.walletRequest.message));
      readSteady = () => w.elapsed;
      await refuses(w, 'unavailable', () => w.request(msg.walletRequest.message));
    }, {purchase: p});
  }
  // A monotonic counter that drops by even one millisecond below its start refuses and stays refused when it recovers.
  for (const kind of PAID_KINDS) for (const phase of PHASES) {
    const paidWorld = await createWorld(t);
    paidWorld.elapsed = 10_000;
    await paidStep(paidWorld, kind, async ({owner, input}) => {
      await stopsAt(paidWorld, await paidWorld.runPaid(owner, input), phase, 'unavailable', async () => {
        paidWorld.elapsed = 9_999;
        await refusesPhases(paidWorld, 'unavailable', input);
        paidWorld.elapsed = 10_000;
        await refusesPhases(paidWorld, 'unavailable', input);
      });
    }, {purchase: makePurchase()});
  }
  // A monotonic counter that advances mid-step and then drops back together with the calendar (zero gap) refuses and stays refused.
  const mid = makePurchase(), midMsg = await w.input(mid, 'delegation');
  await inStep(w, 1, async ({owner}) => {
    Object.assign(w, {now: NOW + 3_000, elapsed: 3_000});
    await w.guard.expect(owner, midMsg);
    Object.assign(w, {now: NOW + 2_000, elapsed: 2_000});
    await refuses(w, 'unavailable', () => w.request(midMsg.walletRequest.message));
    Object.assign(w, {now: NOW + 3_000, elapsed: 3_000});
    await refuses(w, 'unavailable', () => w.request(midMsg.walletRequest.message));
  }, {purchase: mid});
});

row('a monotonic counter that drops between the two reads of one check refuses and marks the step, while running out of time leaves no mark', async t => {
  let readSteady = () => w.elapsed;
  const w = await createWorld(t, {ports: {monotonic: () => readSteady()}});
  const p = makePurchase(), msg = await w.input(p, 'delegation');
  await inStep(w, 1, async ({owner}) => {
    Object.assign(w, {now: NOW + 1_000, elapsed: 1_000});
    await w.guard.expect(owner, msg);
    w.now = NOW + 3_000;
    let calls = 0;
    readSteady = () => (++calls === 1 ? 4_000 : 2_000);
    await refuses(w, 'unavailable', () => w.request(msg.walletRequest.message));
    readSteady = () => w.elapsed;
    w.elapsed = 4_000;
    await refuses(w, 'unavailable', () => w.request(msg.walletRequest.message));
  }, {purchase: p});
  w.reset();
  // Running out of time alone does not keep the out-of-range counter value or mark the step.
  const timed = makePurchase(), timedMsg = await w.input(timed, 'delegation');
  await inStep(w, 1, async ({owner}) => {
    Object.assign(w, {now: NOW + 1_000, elapsed: 1_000});
    await w.guard.expect(owner, timedMsg);
    Object.assign(w, {now: NOW + 12_000, elapsed: 12_000});
    await refuses(w, 'unavailable', () => w.request(timedMsg.walletRequest.message));
    Object.assign(w, {now: NOW + 2_000, elapsed: 2_000});
    await w.request(timedMsg.walletRequest.message);
  }, {purchase: timed});
});

row('an unreadable calendar read during the approval expiry check of an open step refuses approval_expired and stays refused, while plain expiry leaves no mark', async t => {
  const valueOf = reading => typeof reading === 'function' ? reading() : reading;
  let readNow = () => w.now;
  const w = await createWorld(t, {ports: {clock: {now: () => readNow()}}});
  for (const bad of [null, NaN, Infinity, -1, () => { throw new Error('clock_unreadable'); }]) {
    const p = makePurchase(), msg = await w.input(p, 'delegation');
    await inStep(w, 1, async ({owner}) => {
      await w.guard.expect(owner, msg);
      let calls = 0;
      readNow = () => (++calls === 2 ? valueOf(bad) : w.now);
      await refuses(w, 'approval_expired', () => w.request(msg.walletRequest.message));
      readNow = () => w.now;
      await refuses(w, 'unavailable', () => w.request(msg.walletRequest.message));
    }, {purchase: p});
    w.reset();
  }
  // A valid calendar reading past the approval expiry refuses approval_expired without marking the step.
  const exp = makePurchase({expiresAt: NOW + 5_000}), expMsg = await w.input(exp, 'delegation');
  await inStep(w, 1, async ({owner}) => {
    await w.guard.expect(owner, expMsg);
    Object.assign(w, {now: NOW + 5_000, elapsed: 5_000});
    await refuses(w, 'approval_expired', () => w.request(expMsg.walletRequest.message));
    w.now = NOW + 4_000;
    await w.request(expMsg.walletRequest.message);
  }, {purchase: exp});
});

row('beginStep refuses when only its third monotonic counter read fails', async t => {
  const valueOf = reading => typeof reading === 'function' ? reading() : reading;
  let readSteady = () => w.elapsed;
  const w = await createWorld(t, {ports: {monotonic: () => readSteady()}});
  const purchase = makePurchase();
  await w.journal.withLock(async owner => {
    await w.prepare(owner, purchase);
    for (const bad of [null, () => { throw new Error('clock_unreadable'); }]) {
      let calls = 0;
      readSteady = () => (++calls === 3 ? valueOf(bad) : w.elapsed);
      await refuses(w, 'unavailable', () => w.step(owner, purchase, 1, assert.fail));
      readSteady = () => w.elapsed;
    }
  });
});

row('the network fence timer uses the later of the current and kept monotonic counter values', async t => {
  let readSteady = () => w.elapsed;
  const w = await createWorld(t, {ports: {monotonic: () => readSteady()}});
  const p = makePurchase(), msg = await w.input(p, 'delegation');
  await inStep(w, 1, async ({owner}) => {
    await w.guard.expect(owner, msg);
    Object.assign(w, {now: NOW + 5_000, elapsed: 9_995});
    let calls = 0, fenceTimer, fenceAnswered = false;
    readSteady = () => (++calls >= 3 ? 5_000 : w.elapsed);
    w.onFence = () => new Promise(resolve => {
      fenceTimer = setTimeout(() => { fenceAnswered = true; resolve(); }, 300);
    });
    try {
      await refuses(w, 'unavailable', () => w.request(msg.walletRequest.message));
    } finally {
      clearTimeout(fenceTimer);
      w.onFence = null;
      readSteady = () => w.elapsed;
    }
    assert.equal(fenceAnswered, false);
  }, {purchase: p});
});

row('a renewed delegation step refuses when the two clocks move apart and signs in a new step', async t => {
  for (const gap of GAPS) {
    const w = await createWorld(t), purchase = makePurchase();
    let input;
    await renewed(w, async ({owner, input: renewalInput}) => {
      input = renewalInput;
      w.onFence = () => { w.now = NOW + gap; };
      await refuses(w, 'unavailable', () => w.sign(owner, input));
      assert.deepEqual(w.intents(owner, purchase), []);
      w.now = NOW;
      w.onFence = null;
      await refuses(w, 'unavailable', () => w.sign(owner, input));
    }, {purchase});
    await w.journal.withLock(owner => w.step(owner, purchase, 'R', () => w.sign(owner, input), {stages: ['anchor']}));
  }
});

row('KILL created during the fence read refuses the paid write, because the stop check reruns after the await', t => savesRefuse(t, [
  ['writes_stopped', ({w}) => { w.onFence = w.stop; }],
  [SIMULATED, ({w}) => { w.onFence = () => { w.isMarked = true; }; }],
  ['tp1_local_binding_changed', ({w}) => { w.onFence = () => { w.localReader = () => ({...w.owner.currentLocal(), connectionId: randomUUID()}); }; }],
]));

row('any other save during the fence read, or between the claim and any later phase, refuses the paid write', async t => {
  await everySave(t, async ({w, owner, input, save, attempt}) => {
    const {slot, entry} = savedMarks(w, input);
    w.onFence = () => writeElsewhere(w, owner);
    await refuses(w, CONFLICT, attempt, {journal: false});
    assert.deepEqual({...savedMarks(w, input), revision: null}, {revision: null, active: null, entry, slot}, save);
  });
  // The other save may also land right after the claim's own, before the claim is read back.
  await everyPaid(t, async ({w, owner, kind, input}) => {
    const {shown} = await w.runPaid(owner, input, 'permit');
    w.onUpdate = () => { w.onUpdate = null; return writeElsewhere(w, owner); };
    await refuses(w, CONFLICT, () => w.claim(owner, shown), {journal: false});
    assert.equal(savedMarks(w, input).slot, claimedAs(kind));
    await refusesPhases(w, UNCLAIMED);
  });
  await stopsSends(t, UNCLAIMED, ({w, owner}) => writeElsewhere(w, owner), [['anchor-create', 'confirmTx'], ...EVERY_PAYMENT_PHASE]);
});

row('both paid writes are refused when the current reservation of the purchase does not cover their stage', async t => {
  await savesRefuse(t, [['purchase_reservation_day_changed', ({w}) => { w.onFence = () => { w.now = MIDNIGHT; }; }], [UNCOVERED, ({handle}) => handle.release()]],
    {deadlineAt: LATE});
  await stopsSends(t, UNCOVERED, ({handle}) => handle.release(), [['anchor-create', 'sign'], ['payment', 'confirmTx']]);
  const w = await createWorld(t);
  for (const kind of PAID_KINDS) await w.journal.withLock(async owner => {
    const purchase = makePurchase();
    await w.prepare(owner, purchase, {reserve: false});
    const shown = w.decide(await w.preview(await w.paidInput(owner, purchase, kind)));
    await w.step(owner, purchase, shown.approval, () => refuses(w, UNCOVERED, () => w.record(owner, shown)), {stages: []});
  });
});

row('The guard records the original transfer before granting a permit', async t => {
  await everyPaid(t, async ({w, owner, purchase, kind, input}) => {
    const {purchaseId, approval, operationId, originalRequest, material} = input, slot = slotOf(input), view = await w.preview(input), shown = w.decide(view);
    const refusedCopies = async (code, changes) => {
      for (const change of changes) await refuses(w, code, () => w.record(owner, altered(shown, change)));
    };
    const at = height => (copy, details) => { details.referenceBlock = height; };
    await refusedCopies(UNKNOWN, [copy => { copy.note = 'extra'; }, copy => { copy.kind = 'transfer'; }, copy => { delete copy.kind; },
      copy => { copy.approval = 3 - approval; }, copy => { copy.approval = 'R'; }]);
    await refusedCopies(WRONG_SCOPE, [copy => { copy.purchaseId = newPurchaseId(); }, copy => { copy.operationId = 'other'; }]);
    await refusedCopies(BAD_RECORD, [copy => { delete copy.originalRequest; }, copy => { copy.originalRequest = copy.content; },
      copy => { copy.originalRequest.params.push({}); }, copy => { copy.originalRequest.note = 'extra'; }, copy => { copy.originalRequest.method = 'sign'; },
      copy => { transactionOf(copy).gcr_edits = []; }, ...['network_fee', 'rpc_fee', 'additional_fee'].map(fee => copy => { transactionOf(copy).transaction_fee[fee] = 1; }),
      copy => { transactionOf(copy).transaction_fee.rpc_address = OTHER_PAYEE; }, copy => { transactionOf(copy).from_ed25519_address = OTHER_PAYEE; }]);
    await refusedCopies(BAD_MATERIAL, [copy => { delete copy.content; }, copy => { copy.material = {}; }, copy => { copy.material.note = 'extra'; },
      copy => { copy.content.note = 'extra'; }, (copy, details) => { details.note = 'extra'; }, (copy, details) => { details.debit.tipDem = '0'; },
      (copy, details) => { delete details.debit.note; }, (copy, details) => { details.action = 'other'; }, (copy, details) => { details.nonceSource = 'other'; },
      (copy, details) => { details.evidence = null; }, (copy, details) => { details.network = 'other'; }, (copy, details) => { details.observedNonce = 2; },
      copy => { copy.content.address = OTHER_PAYEE; }, copy => { copy.content.purpose = 'x'.repeat(300_000); },
      copy => { transactionOf(copy).timestamp = 0; }, (copy, details) => { details.nonce = details.observedNonce = 2; }, paidCopy.network,
      ...[undefined, null, -1, 1.5, '1'].map(at)]);
    if (kind === 'payment') {
      const {operation} = purchase;
      for (const [path, value] of [['termsHash', 'a'.repeat(64)], ['terms.price.amountOs', '2'], ['terms.price.amount', '2'], ['terms.seller.payee', OTHER_PAYEE],
        ['terms.buyer.wallet', OTHER_PAYEE]]) {
        const other = structuredClone(operation);
        put(other, path, value);
        w.operations.set(purchaseId, other);
        await refuses(w, BAD_MATERIAL, () => w.record(owner, shown));
      }
      w.operations.set(purchaseId, operation);
      const connection = {connectionId: randomUUID()};
      await refusedCopies(BAD_MATERIAL, [(copy, details) => { for (const place of [details, copy.material.transactionSummary]) Object.assign(place.networkBinding, connection); }]);
    }
    await refusedCopies(movesOther(kind), [paidCopy.receiver, paidCopy.amount]);
    assert.equal(savedMarks(w, input).slot, null);

    // The driver asks for a permit as soon as the record resolves, so each barrier must hold it back.
    const start = w.effects(), begun = w.trace.length;
    let release;
    const hold = name => new Promise(reached => { w[name] = () => { reached(); return new Promise(resolve => { release = resolve; }); }; });
    const beforeSave = hold('onFence'), offered = structuredClone(shown);
    const permitted = w.record(owner, offered).then(saved => w.permit(view).then(permit => ({saved, permit})));
    for (const member of ['content', 'material', 'originalRequest']) offered[member] = {changed: 'after the call'};
    await beforeSave;
    assert.deepEqual(w.effects(), start);
    w.onFence = null;
    const afterSave = hold('onUpdate');
    release();
    await afterSave;
    assert.deepEqual({...w.effects(), journal: null}, {...start, journal: null});
    const kept = savedSlots(w, input)[slot];
    w.onUpdate = null;
    release();
    const {saved, permit} = await permitted;
    assert.deepEqual(w.trace.slice(begun), ['bind', 'fence', 'record', 'permit']);
    assert.equal(saved.revision, savedMarks(w, input).revision);
    const request = canonicalize({method: 'preparedWrite', operationId, content: shown.content}), original = canonicalize(originalRequest);
    const texts = Object.fromEntries(Object.entries(material).map(([name, value]) => [name, canonicalize(value)]));
    assert.deepEqual(kept, {version: 1, closed: false, writeState: 'approved', bindingHash: w.section(owner).approvals[purchaseId][approval].bindingHash,
      request, requestHash: sha256Hex(request), originalRequest: original, originalRequestHash: sha256Hex(original),
      material: texts, materialHashes: Object.fromEntries(Object.entries(texts).map(([name, text]) => [name, sha256Hex(text)]))});
    assert.equal(Object.hasOwn(JSON.parse(kept.request).content.content, 'referenceBlock'), false);
    await w.claim(owner, shown);
    await sendsOnce(w, {shown, permit});
  });
  // A preview without a block height is accepted and still compared in every other field.
  for (const kind of PAID_KINDS) {
    const w = await createWorld(t);
    await paidStep(w, kind, async ({owner, purchase, input}) => {
      const slot = slotOf(input), shown = w.decide(await w.preview(input));
      assert.equal(Object.hasOwn(shown.content.content, 'referenceBlock'), false);
      const refusedCopies = async (code, changes) => {
        for (const change of changes) await refuses(w, code, () => w.record(owner, altered(shown, change)));
      };
      await refusedCopies(BAD_MATERIAL, [
        copy => { copy.content.note = 'extra'; }, (copy, details) => { details.note = 'extra'; },
        (copy, details) => { details.debit.tipDem = '0'; }, (copy, details) => { delete details.debit.note; },
        (copy, details) => { details.action = 'other'; }, (copy, details) => { details.nonceSource = 'other'; },
        (copy, details) => { details.network = 'other'; }, (copy, details) => { details.observedNonce = 2; },
        (copy, details) => { details.nonce = details.observedNonce = 2; }, copy => { copy.content.address = OTHER_PAYEE; },
        paidCopy.network,
      ]);
      await refusedCopies(movesOther(kind), [paidCopy.receiver, paidCopy.amount]);
      if (kind === 'payment') {
        const {operation} = purchase;
        for (const [path, value] of [['termsHash', 'a'.repeat(64)], ['terms.price.amountOs', '2'], ['terms.seller.payee', OTHER_PAYEE], ['terms.buyer.wallet', OTHER_PAYEE]]) {
          const other = structuredClone(operation);
          put(other, path, value);
          w.operations.set(purchase.id, other);
          await refuses(w, BAD_MATERIAL, () => w.record(owner, shown));
        }
        w.operations.set(purchase.id, operation);
      }
      const saved = await w.record(owner, shown);
      const kept = savedSlots(w, input)[slot];
      assert.equal(saved.revision, savedMarks(w, input).revision);
      assert.equal(Object.hasOwn(JSON.parse(kept.request).content.content, 'referenceBlock'), false);
    });
  }
  // A record that reads back with another body, another original or another owner's binding is no record.
  for (const kind of PAID_KINDS) {
    const w = await createWorld(t);
    for (const [code, change] of [[BAD_RECORD, slot => { slot.originalRequest = slot.request; }], [BAD_RECORD, slot => { delete slot.originalRequest; }],
      [BAD_RECORD, slot => { slot.bindingHash = 'a'.repeat(64); }], [CONFLICT, slot => { slot.writeState = 'issued'; }]])
      await paidStep(w, kind, async ({owner, purchase, input}) => {
        const shown = w.decide(await w.preview(input));
        w.onUpdate = () => { w.onView = section => {
          const copy = structuredClone(section);
          change(copy.useIntents[purchase.id][slotOf(input)]);
          return copy;
        }; };
        await refuses(w, code, () => w.record(owner, shown), {journal: false});
        w.reset();
        await refusesPhases(w, UNCLAIMED);
        await refuses(w, SPENT, () => w.claim(owner, shown));
      });
  }
});

row('A fresh guard checks the saved transfer against its preview', async t => {
  await everyPaid(t, async ({w, owner, purchase, input}) => {
    const {shown} = await w.runPaid(owner, input, 'record'), {content, originalRequest, operationId} = shown;
    const expected = {operationId, content, originalRequest, writeState: 'approved'};
    // The restarted process has the files, the saved purchase and a new connection.
    const later = await createWorld(t);
    fs.copyFileSync(w.journalFile, later.journalFile);
    fs.cpSync(join(w.dir, 'budget'), join(later.dir, 'budget'), {recursive: true});
    later.operations.set(purchase.id, purchase.operation);
    await later.reopen();
    assert.notEqual(later.binding.local.connectionId, w.binding.local.connectionId);
    const start = later.effects(), kept = await later.guard.retained(input);
    assert.deepEqual(kept, expected);
    for (const value of [kept, kept.content, kept.content.content.debit, kept.originalRequest.params]) assert.ok(Object.isFrozen(value));
    later.allowed = new Set();
    later.now = purchase.approval1.expiresAt;
    assert.deepEqual(await later.guard.retained(input), expected, 'reading back needs no open approval');
    later.reset();
    assert.deepEqual(later.effects(), start);
    await later.journal.withLock(fresh => later.step(fresh, purchase, input.approval, async () => {
      const again = await later.preview(await later.paidInput(fresh, purchase, input.kind)), isPayment = input.kind === 'payment';
      for (const call of [() => later.record(fresh, again.shown), ...isPayment ? [] : [() => later.refresh(fresh, again.shown)], () => later.claim(fresh, again.shown)])
        await refuses(later, SPENT, call);
      // The preview of a CREATE names no connection and is the same in every process. The one of a payment is saved anew before its claim.
      if (!isPayment) return assert.deepEqual(again.shown, shown);
      assert.deepEqual(await later.guard.retained(input), expected);
      await later.refresh(fresh, again.shown);
      expected.content = again.shown.content;
    }));
    assert.deepEqual(await later.guard.retained(input), expected);
  });
});

/** Change a kept write's texts and compute all their hashes again, as someone who can rewrite the file would. */
const rehashed = change => (slot, section, id) => {
  const texts = {request: JSON.parse(slot.request), originalRequest: JSON.parse(slot.originalRequest),
    material: Object.fromEntries(Object.entries(slot.material).map(([name, text]) => [name, JSON.parse(text)]))};
  change(texts, texts.request.content.content, section, id);
  const material = Object.fromEntries(Object.entries(texts.material).map(([name, value]) => [name, canonicalize(value)]));
  const [request, originalRequest] = [texts.request, texts.originalRequest].map(canonicalize);
  Object.assign(slot, {request, originalRequest, material, requestHash: sha256Hex(request), originalRequestHash: sha256Hex(originalRequest),
    materialHashes: Object.fromEntries(Object.entries(material).map(([name, text]) => [name, sha256Hex(text)]))});
};

row('a saved paid write that is missing, closed or changed in any part is refused, with nothing signed, sent or rewritten', async t => {
  for (const kind of PAID_KINDS) {
    const w = await createWorld(t), saved = [];
    for (let n = 0; n < 2; n++) await paidStep(w, kind, async ({owner, purchase, input}) => {
      await refuses(w, 'approval_intent_missing', () => w.guard.retained(input));
      await w.runPaid(owner, input, 'record');
      saved.push({purchase, input});
    });
    await w.reopen();
    const [{purchase, input}, other] = saved, {id, operation} = purchase, slot = slotOf(input), read = () => w.guard.retained(input);
    const newBinding = change => (kept, section) => {
      const record = section.approvals[id][input.approval], binding = JSON.parse(record.binding);
      change(binding);
      record.binding = canonicalize(binding);
      kept.bindingHash = record.bindingHash = sha256Hex(record.binding);
    };
    for (const change of [
      kept => { kept.request = kept.request.replace('"nonce":1', '"nonce":2'); }, kept => { kept.originalRequest += ' '; },
      kept => { kept.material.feeCeilingOs = '"1"'; }, kept => { delete kept.originalRequest; }, kept => { delete kept.request; }, kept => { kept.writeState = 'other'; },
      ...['requestHash', 'originalRequestHash', 'bindingHash'].map(name => kept => { kept[name] = 'a'.repeat(64); }),
      kept => { kept.materialHashes.feeCeilingOs = 'a'.repeat(64); },
      (kept, section) => { section.useIntents[id][slot] = section.useIntents[other.purchase.id][slot]; },
      rehashed(texts => { texts.originalRequest = texts.request.content; }), rehashed(({request}) => { request.operationId = other.purchase.id; }),
      // Whole and correctly hashed, so only the guard's own comparison can tell.
      rehashed((texts, {debit}) => { debit.totalOs = '1'; }), rehashed((texts, details) => { details.nonceSource = 'other'; }),
      rehashed((texts, details) => { details.sending = null; }),
      rehashed(({material}, details) => {
        for (const binding of [details.networkBinding, material.transactionSummary?.networkBinding]) if (binding) binding.endpoint = 'https://other.example.invalid/';
      }),
      kind === 'payment' ? newBinding(binding => { binding.challenge.binding['amount-os'] = '2'; }) : newBinding(binding => { binding.agreement.rail = 'demos-native:OTHER'; }),
    ]) {
      w.onView = section => {
        const copy = structuredClone(section);
        change(copy.useIntents[id][slot], copy, id);
        return copy;
      };
      await refuses(w, BAD_RECORD, read);
      w.reset();
    }
    for (const changed of [undefined, {...operation, id: other.purchase.id}, {...operation, terms: {...operation.terms, price: {...operation.terms.price, amountOs: '2'}}}]) {
      w.operations.set(id, changed);
      await refuses(w, BAD_RECORD, read);
    }
    w.operations.set(id, operation);
    await refuses(w, 'approval_intent_missing', () => w.guard.retained({...input, purchaseId: newPurchaseId()}));
    await refuses(w, UNKNOWN, () => w.guard.retained({...input, approval: 3 - input.approval}));
    assert.equal((await read()).writeState, 'approved');
    await w.journal.withLock(owner => w.guard.closeBinding(owner, input));
    await refuses(w, 'approval_slot_closed', read);
  }
});

row('a kept paid request holds no key, node login, permit, preview handle or lock capability, and closing its approval drops both bodies and keeps every hash and the write state', async t => {
  await everyPaid(t, async ({w, owner, input}) => {
    const {purchaseId, approval} = input, slot = slotOf(input), view = await w.preview(input), shown = w.decide(view);
    for (const name of ['authorization', 'effectPass', 'lockOwner', 'passphrase']) for (const place of [copy => copy.material, copy => copy.content.content])
      await refuses(w, BAD_MATERIAL, () => w.record(owner, altered(shown, copy => { place(copy)[name] = 'x'; })));
    for (const extra of [{prepared: view.prepared}, {signedContent: {}}]) await refuses(w, UNKNOWN, () => w.record(owner, {...shown, ...extra}));
    const run = await w.runPaid(owner, input);
    await sendsOnce(w, run);
    const saved = fs.readFileSync(w.journalFile, 'utf8'), hashes = withoutBodies(savedSlots(w, input)[slot]);
    assert.deepEqual(Object.keys(hashes).sort(), ['bindingHash', 'closed', 'materialHashes', 'originalRequestHash', 'requestHash', 'version', 'writeState']);
    for (const {headers} of w.logins) assert.ok(!saved.includes(headers.signature));
    assert.doesNotMatch(saved, /paidApproval|prepared"|signedContent|passphrase/);
    await w.guard.closeBinding(owner, {purchaseId, approval});
    assert.deepEqual(savedSlots(w, input)[slot], {...hashes, closed: true, writeState: 'issued'});
    await refusesPhases(w, 'approval_binding_closed');
  });
});

row('a failed file sync or an uncertain commit of a paid write, of its fresh preview or of its claim gives no result, permit, signature or send', async t => {
  for (const [fault, code] of Object.entries(SYNC_FAULTS)) {
    const {state, fsImpl} = failingFs(), done = [];
    await everySave(t, async ({w, purchase, kind, input, save, attempt}) => {
      const before = savedMarks(w, input);
      state.armed = fault;
      await refuses(w, code, attempt, {journal: fault !== 'directory'});
      assert.equal(state.armed, null);
      // Whether the file or only its directory was not synced decides which of the two states is found again.
      const written = {revision: before.revision + 1, active: save === 'claim' && input.approval === 2 ? purchase.id : null,
        entry: save === 'claim' && before.entry ? 'issued' : before.entry, slot: save === 'claim' ? claimedAs(kind) : 'approved'};
      const expected = fault === 'directory' ? written : before;
      assert.deepEqual(savedMarks(w, input), expected);
      if (fault === 'directory') await assert.rejects(attempt, {code}, 'an uncertain save ends the use of this lock owner');
      else if (save === 'claim') await refuses(w, ISSUED, attempt);
      else await attempt();
      done.push({w, input, writeState: save === 'claim' && fault === 'directory' ? claimedAs(kind) : 'approved'});
    }, {world: {fsImpl}});
    assert.equal(done.length, PAID_KINDS.length * SAVES.length);
    for (const w of new Set(done.map(({w}) => w))) await w.reopen();
    for (const {w, input, writeState} of done) assert.equal((await w.guard.retained(input)).writeState, writeState);
  }
});

row('each paid write counts one real transaction signature and one send, and its node logins are counted apart', async t => {
  await everyPaid(t, async ({w, owner, kind, input}) => {
    const run = await w.runPaid(owner, input), {artifactSignatures, transactionSignatures, rpcSignatures, dispatches} = w.effects();
    const {trace} = w, begun = trace.length;
    await sendsOnce(w, run);
    const after = w.effects();
    assert.deepEqual([after.artifactSignatures, after.transactionSignatures, after.dispatches], [artifactSignatures, transactionSignatures + 1, dispatches + 1]);
    assert.ok(after.rpcSignatures - rpcSignatures >= w.logins.length);
    assert.deepEqual(w.logins.map(({body}) => JSON.parse(body).params[0].extra), ['confirmTx', 'broadcastTx']);
    assert.deepEqual(trace.slice(begun), kind === 'anchor-create' ? ['sign', ...PHASES] : PHASES);
    const answer = await w.send(run.shown.originalRequest, run.permit, run.shown.material.feeCeilingOs);
    assert.equal(answer.error.code, 'paid_approval_used');
    assert.deepEqual(w.effects(), after);
  });
});

row('the fee limit covers the transaction fee and not the price or the storage fee, and a preview that does not add up is refused', async t => {
  await everyPaid(t, async ({w, owner, kind, input}) => {
    const shown = w.decide(await w.preview(input)), refused = (code, change) => refuses(w, code, () => w.record(owner, altered(shown, change)));
    for (const parts of [{networkFeeDem: '18'}, {rpcFeeDem: '17'}, {additionalFeeDem: '17'}, {sellerAmountDem: '3'}, {networkFeeDem: '-1'}, {networkFeeDem: '01'}])
      await refused(BAD_MATERIAL, priced(parts));
    for (const [name, value] of [['networkFeeDem', '2'], ['totalDem', '9'], ['totalOs', '1'], ['networkFeeDem', '1.0000000001'], ['networkFeeDem', '1e0'], ['totalOs', 3]])
      await refused(BAD_MATERIAL, (copy, {debit}) => { debit[name] = value; });
    if (kind === 'anchor-create') for (const storageFeeDem of ['0', '2']) await refused(BAD_MATERIAL, priced({storageFeeDem}));
    // The record and the preview name one limit. A payment's is also the approved one, and none is above the installed one.
    const ceiling = BigInt(PAID_WRITE_FEE_CEILING_OS);
    for (const other of [ceiling - 1n, ceiling + 1n].map(String)) {
      await refused(BAD_MATERIAL, (copy, details) => { details.feeCeilingOs = other; });
      await refused(BAD_MATERIAL, copy => { copy.material.feeCeilingOs = other; });
      if (kind === 'payment' || BigInt(other) > ceiling) await refused(BAD_MATERIAL, limitedTo(other));
    }
    for (const other of ['0', '01', '1.0', undefined, Number(ceiling)]) await refused(BAD_MATERIAL, limitedTo(other));
  });
  // One DEM of gas and fourteen for the network are exactly the limit that a CREATE of three leaves. The price comes on top.
  const w = await createWorld(t);
  await paidStep(w, 'payment', async ({owner, input}) => {
    w.node({networkFee: 14});
    const run = await w.runPaid(owner, input);
    assert.equal(run.shown.content.content.debit.totalDem, '16');
    await sendsOnce(w, run);
  });
});

const withLimit = limitOs => ({purchase: makePurchase({feeCeilingOs: String(limitOs), createCeilingOs: String(limitOs)})});

row('a payment and a CREATE with a lower fee limit are recorded with exactly that limit, and the wallet pass opened with it sends each once', async t => {
  // The installed wallet counts the storage of a CREATE against its limit too, so this one needs a DEM more.
  const limits = {'anchor-create': 3n * DEM, payment: 2n * DEM};
  await everyPaid(t, async ({w, owner, purchase, kind, input}) => {
    const run = await w.runPaid(owner, input), {content} = run.shown, {material} = savedSlots(w, input)[slotOf(input)], limitOs = String(limits[kind]);
    assert.deepEqual([content.content.feeCeilingOs, JSON.parse(material.feeCeilingOs)], [limitOs, limitOs]);
    assert.deepEqual((await w.guard.retained(input)).content, content);
    await sendsOnce(w, run);
    assert.equal(w.permits, 1);
    // The day's reservation is still two full limits, two DEM of storage and the price of one.
    assert.equal(w.ledger.spentToday(), 2n * BigInt(PAID_WRITE_FEE_CEILING_OS) + 3n * DEM);
    const {entries} = JSON.parse(fs.readFileSync(w.journalFile, 'utf8'));
    if (kind === 'payment') assert.equal(entries[purchase.id].feeCeilingOs, PAID_WRITE_FEE_CEILING_OS);
  }, kind => withLimit(limits[kind]));
});

row('a payment whose fee limit is one unit below or above the one of Approval 2 is refused before the wallet, also as a fresh preview', async t => {
  const limitOs = 5n * DEM, w = await createWorld(t);
  await paidStep(w, 'payment', async ({owner, input}) => {
    const others = [limitOs - 1n, limitOs + 1n, BigInt(PAID_WRITE_FEE_CEILING_OS)].map(String), refusesOthers = async (code, save) => {
      for (const other of others) {
        const shown = w.decide(await w.preview({...input, material: {...input.material, feeCeilingOs: other}}));
        assert.equal(shown.content.content.feeCeilingOs, other);
        await refuses(w, code, () => save(owner, shown));
      }
    };
    await refusesOthers(BAD_MATERIAL, w.record);
    assert.equal(savedMarks(w, input).slot, null);
    await w.runPaid(owner, input, 'record');
    w.node({height: 2, networkFee: 2});
    await refusesOthers(SPENT, w.refresh);
    const view = await w.preview(input), shown = w.decide(view);
    await w.refresh(owner, shown);
    const permit = await w.permit(view);
    await w.claim(owner, shown);
    await sendsOnce(w, {shown, permit});
    assert.equal(w.permits, 1);
  }, withLimit(limitOs));
});

row('the renewed page opens for exactly the fresh previews that the refresh accepts', async t => {
  await everyPaid(t, async ({w, owner, purchase: {id}, kind, input}) => {
    const [build, chargedOs] = kind === 'payment' ? [paymentWriteCard, String(CREATE_COST)] : [anchorCreateCard, '0'];
    const cardOf = ({content}) => build({purchaseId: id, operationId: id, content, feeCeilingOs: content.content.feeCeilingOs, chargedOs});
    const first = w.decide(await w.preview(input)), renewed = shown => renewedApprovalCard(cardOf(first), cardOf(shown));
    await w.record(owner, first);
    w.node({height: 2, networkFee: 2});
    const view = await w.preview(input), shown = w.decide(view);
    const others = {gas: priced({sdkGasDem: '2'}), 'RPC fee': priced({rpcFeeDem: '1'}), evidence: (copy, details) => { details.evidence += ' '; }, purpose: ({content}) => { content.purpose += ' More.'; },
      nonce: paidCopy.nonce, ...(kind === 'payment' ? {limit: limitedTo(String(14n * DEM))} : {})};
    for (const [name, change] of Object.entries(others)) {
      const other = altered(shown, change);
      assert.throws(() => renewed(other), {code: 'approval_card_invalid'}, name);
      await refuses(w, SPENT, () => w.refresh(owner, other));
    }
    assert.match(renewed(shown).rows[0][1], /^The network fee changed\./);
    await w.refresh(owner, shown);
    const permit = await w.permit(view);
    await w.claim(owner, shown);
    await sendsOnce(w, {shown, permit});
  });
});

row('a renewal needs the unused selection of its own page, and changes nothing about a payment that may be out', async t => {
  const w = await createWorld(t, {ports: {consumeApprovedSelection}}), page = createPageApproval({now: () => w.now});
  t.after(() => page.close());
  await paidStep(w, 'payment', async ({owner, purchase, input}) => {
    await w.runPaid(owner, input);
    const {id} = purchase, {approvedSelection: forged, ...renewed} = await w.renewal(purchase);
    const approveOnPage = async () => {
      const link = await page.prepareReapproval({...renewed, stopped: () => false});
      link.activate();
      // `fetch` reaches only the fixture node here.
      const press = http.request(link.url + '/approve', {method: 'POST', agent: false}).end(), [response] = await once(press, 'response');
      assert.equal(response.resume().statusCode, 200);
      assert.equal(await link.decision, 'approved');
      return link.takeSelection();
    };
    const record = change => () => w.guard.recordReapproval(owner, {...renewed, ...change}), INVALID = 'approval_selection_invalid';
    await refuses(w, INVALID, record({approvedSelection: forged}));
    const wasted = await approveOnPage();
    await refuses(w, INVALID, record({approvedSelection: wasted, payload: {...renewed.payload, sessionPublicKey: sha256Hex('another')}}));
    await refuses(w, INVALID, record({approvedSelection: wasted}));

    const state = () => {
      const {active, entries, approvals: {[id]: approvals}, useIntents} = JSON.parse(fs.readFileSync(w.journalFile, 'utf8')), effects = w.effects();
      delete approvals.R; // the record under test writes these two
      delete effects.journal;
      return {effects, active, entries, approvals, slots: useIntents[id]};
    };
    const approvedSelection = await approveOnPage(), before = state();
    assert.deepEqual([before.entries[id].payment, before.slots['2:payment'].writeState], ['issued', 'issued']);
    assert.equal((await record({approvedSelection})()).round, 1);
    assert.deepEqual(state(), before);
    await refuses(w, INVALID, record({approvedSelection}));
    await refuses(w, ISSUED, () => w.claim(owner, input));
  });
});

row('a CREATE may get another fee limit with its fresh preview, and is sent once under the last one', async t => {
  const w = await createWorld(t);
  await paidStep(w, 'anchor-create', async ({owner, input}) => {
    await w.runPaid(owner, input, 'record');
    w.node({networkFee: 2, height: 2});
    const feeCeilingOs = String(4n * DEM), view = await w.preview({...input, material: {...input.material, feeCeilingOs}}), shown = w.decide(view);
    await w.refresh(owner, shown);
    assert.equal((await w.guard.retained(input)).content.content.feeCeilingOs, feeCeilingOs);
    const permit = await w.permit(view);
    await w.claim(owner, shown);
    await sendsOnce(w, {shown, permit});
  }, withLimit(5n * DEM));
});

row("fees one unit above a write's own limit are refused although the installed limit covers them, and room under a limit never covers a wrong price", async t => {
  await everyPaid(t, async ({w, owner, kind, input}) => {
    // One DEM of gas and four for the network are exactly the limit of five.
    w.node({networkFee: 4});
    const view = await w.preview(input), shown = w.decide(view);
    await refuses(w, BAD_MATERIAL, () => w.record(owner, altered(shown, oneOsMore('networkFeeDem'))));
    assert.equal(savedMarks(w, input).slot, null);
    await w.record(owner, shown);
    if (kind === 'anchor-create') return;
    const permit = await w.permit(view);
    await w.claim(owner, shown);
    await sendsOnce(w, {shown, permit});
  }, () => withLimit(5n * DEM));
  const w = await createWorld(t);
  await paidStep(w, 'payment', async ({owner, input}) => {
    const run = w.decide(await w.preview(input)), amountOs = String(DEM + 1n), dearer = structuredClone(input);
    transactionOf(dearer).amount = transactionOf(dearer).data[1].args[1] = dearer.material.transactionSummary.amountOs = amountOs;
    const shown = w.decide(await w.preview(dearer)), {debit} = shown.content.content;
    assert.deepEqual([shown.content.content.amountOs, debit.sellerAmountDem, debit.totalOs], [amountOs, '1.000000001', String(3n * DEM + 1n)]);
    for (const wrong of [shown, altered(run, oneOsMore('sellerAmountDem')), altered(run, (copy, details) => { details.amountDem = '1.000000001'; })])
      await refuses(w, BAD_MATERIAL, () => w.record(owner, wrong));
    await sendsOnce(w, await w.runPaid(owner, input));
  }, withLimit(5n * DEM));
});

row('of two identical paid records only one is saved, and another valid preview, another payee or a second payment is refused', async t => {
  await everyPaid(t, async ({w, owner, kind, input}) => {
    const view = await w.preview(input), shown = w.decide(view);
    w.node({height: 2});
    const other = w.decide(await w.preview(input)), {revision} = savedMarks(w, input);
    w.node(null);
    const answers = await Promise.allSettled([w.record(owner, shown), w.record(owner, structuredClone(shown))]);
    assert.deepEqual(answers.map(({status}) => status).sort(), ['fulfilled', 'rejected']);
    assert.equal(answers.find(({status}) => status === 'rejected').reason.code, SPENT);
    assert.equal(savedMarks(w, input).revision, revision + 1);
    for (const repeat of [shown, other]) await refuses(w, SPENT, () => w.record(owner, repeat));
    assert.deepEqual((await w.guard.retained(input)).content, shown.content);
    const permit = await w.permit(view);
    const claims = await Promise.allSettled([w.claim(owner, shown), w.claim(owner, shown)]);
    assert.deepEqual(claims.map(({status, reason}) => reason?.code ?? status), ['fulfilled', ISSUED]);
    await sendsOnce(w, {shown, permit});
    await refuses(w, SPENT, () => w.record(owner, shown));
    await refuses(w, movesOther(kind), () => w.record(owner, altered(shown, paidCopy.receiver)));
  });
});

row('A Start approval does not approve the payment', async t => {
  const w = await createWorld(t), purchase = makePurchase();
  await w.journal.withLock(async owner => {
    const start = {approvals: [1]}, stages = ['anchor', 'payment'], proof = await w.input(purchase, 'approval-proof');
    await w.preparePaid(owner, purchase, 'payment', {approvals: start.approvals});
    const shown = w.decide(await w.preview(await w.paidInput(owner, purchase, 'payment')));
    await w.step(owner, purchase, 1, async () => {
      await refuses(w, WRONG_SCOPE, () => w.sign(owner, proof));
      await refuses(w, UNKNOWN, () => w.sign(owner, {...proof, approval: 1}));
      for (const call of [w.record, w.refresh, w.claim]) {
        await refuses(w, WRONG_SCOPE, () => call(owner, shown));
        await refuses(w, UNKNOWN, () => call(owner, {...shown, approval: 1}));
      }
      await refusesPhases(w, UNCLAIMED);
    }, {stages});
    await refuses(w, 'approval_binding_missing', () => w.step(owner, purchase, 2, assert.fail, {stages}));
    assert.deepEqual(savedMarks(w, shown), {...savedMarks(w, shown), entry: 'approved', slot: null, active: null});
    // The buyer's second approval is what opens both.
    await w.guard.recordApproval2(owner, purchase.approval2);
    await w.step(owner, purchase, 2, async () => {
      await w.sign(owner, proof);
      await sendsOnce(w, await w.runPaid(owner, shown));
    });
  });
});

row("finalCheck in a fresh Start step checks the step's approval at every phase that the saved write allows", async t => {
  await everyPaid(t, async ({w, owner, kind, input, handle}) => {
    const {shown, permit} = await w.runPaid(owner, input, 'permit');
    await refusesPhases(w, UNCLAIMED);
    await w.claim(owner, shown);
    const checksPhases = async allowed => {
      for (const phase of PHASES) {
        if (allowed.includes(phase)) assert.equal(w.guard.finalCheck({phase}), undefined);
        else await refuses(w, UNCLAIMED, () => w.guard.finalCheck({phase}));
      }
      await refuses(w, UNKNOWN, () => w.guard.finalCheck({phase: 'other'}));
      for (const [code, change] of [['approval_expired', () => { w.now = NOW + 10 * MINUTE; }], ['writes_stopped', w.stop], ['unavailable', () => { w.elapsed = LATE - NOW; }],
        [SIMULATED, () => { w.isMarked = true; }], ['purchase_reservation_day_changed', () => { w.now = MIDNIGHT; }], [NOT_ALLOWED, () => { w.allowed = new Set([OTHER_PAYEE]); }],
        ['tp1_local_binding_changed', () => { w.localReader = () => { throw new Error('closed'); }; }]]) {
        change();
        await refusesPhases(w, code, input);
        w.reset();
      }
    };
    await checksPhases(kind === 'payment' ? PHASES : ['sign']);
    await sendsOnce(w, {shown, permit});
    if (kind !== 'payment') await checksPhases(PHASES.slice(1));
    handle.release();
    await refusesPhases(w, UNCOVERED, input);
    await w.guard.closeBinding(owner, input);
    await refusesPhases(w, 'approval_binding_closed');
  }, () => ({deadlineAt: LATE}));
});

row('Fee changes across new blocks ask the buyer again and send once', async t => {
  for (const rounds of [1, 2]) await everyPaid(t, async ({w, owner, kind, input}) => {
    w.trace.length = 0;
    let {view, shown} = await w.runPaid(owner, input, 'record');
    for (let round = 1; round <= rounds; round++) {
      w.node({height: 1 + round, networkFee: 1 + round});
      await refuses(w, 'paid_approval_stale', () => w.permit(view));
      const hashes = withoutBodies(savedSlots(w, input)[slotOf(input)]), kept = await w.guard.retained(input);
      view = await w.preview({...input, originalRequest: kept.originalRequest});
      shown = w.decide(view);
      await w.refresh(owner, shown);
      assert.deepEqual(savedSlots(w, input)[`${slotOf(input)}#${round}`], {...hashes, closed: true});
      assert.deepEqual((await w.guard.retained(input)).content, shown.content);
    }
    const permit = await w.permit(view);
    await w.claim(owner, shown);
    await sendsOnce(w, {shown, permit});
    assert.deepEqual([w.decisions, w.permits], [rounds + 1, 1]);
    const again = ['preview', 'decision', 'bind', 'fence', 'refresh'];
    const phases = kind === 'anchor-create' ? ['sign', ...PHASES] : PHASES;
    assert.deepEqual(w.trace, ['preview', 'decision', 'bind', 'fence', 'record', ...Array(rounds).fill(again).flat(), 'permit', 'bind', 'fence', 'claim', ...phases]);
  });
  await everyPaid(t, async ({w, owner, input}) => {
    const {shown} = await w.runPaid(owner, input, 'record');
    w.node({height: 2, networkFee: 3});
    const view = await w.preview(input), fresh = w.decide(view);
    for (const change of [...Object.values(paidCopy), (copy, {debit}) => { debit.networkFeeDem = '2'; }, priced({rpcFeeDem: '1'}), priced({sdkGasDem: '2'}),
      copy => { copy.content.purpose += ' '; }, (copy, details) => { details.evidence = 'other'; }, copy => { transactionOf(copy).timestamp++; }])
      await refuses(w, SPENT, () => w.refresh(owner, altered(fresh, change)));
    await refuses(w, SPENT, () => w.refresh(owner, shown));
    await refuses(w, UNKNOWN, () => w.refresh(owner, {...fresh, note: 'extra'}));
    await w.refresh(owner, fresh);
    await stopsAt(w, {shown: fresh, permit: await w.permit(view)}, 'sign', UNCLAIMED, () => {});
    w.onPhase = null;
    await w.claim(owner, fresh);
    w.node({height: 3, networkFee: 4});
    const late = w.decide(await w.preview(input));
    await refuses(w, ISSUED, () => w.refresh(owner, late));
  });
});

row('A changed network fee asks the buyer again and sends once', async t => {
  for (const [before, after] of [[1, 3], [3, 1]]) await everyPaid(t, async ({w, owner, kind, input}) => {
    w.node({networkFee: before});
    const first = await w.runPaid(owner, input, 'record');
    w.node({networkFee: after, height: 2});
    await refuses(w, 'paid_approval_stale', () => w.permit(first.view));
    const view = await w.preview(input), shown = w.decide(view);
    assert.deepEqual([first, {shown}].map(run => run.shown.content.content.debit.networkFeeDem), [String(before), String(after)]);
    await refuses(w, 'paid_approval_mismatch', () => w.permit({prepared: view.prepared, shown: first.shown}));
    for (const name of ['nonce', 'receiver', 'amount', 'network']) await refuses(w, SPENT, () => w.refresh(owner, altered(shown, paidCopy[name])));
    // The limit of a payment never changes. A CREATE may get another one, but its record and its preview must name the same.
    const other = String(BigInt(PAID_WRITE_FEE_CEILING_OS) - 1n);
    await refuses(w, SPENT, () => w.refresh(owner, altered(shown, kind === 'payment' ? limitedTo(other) : (copy, details) => { details.feeCeilingOs = other; })));
    // The refused permit used up that preview, so the wallet shows the same one again.
    const again = await w.preview(input);
    assert.deepEqual(again.shown, shown);
    await w.refresh(owner, shown);
    const permit = await w.permit(again);
    await w.claim(owner, shown);
    const late = altered(shown, priced({networkFeeDem: '5'}));
    await refuses(w, ISSUED, () => w.refresh(owner, late));
    await sendsOnce(w, {shown, permit});
    await refuses(w, ISSUED, () => w.refresh(owner, late));
    assert.deepEqual([w.decisions, w.permits], [2, 1]);
  });
  // The fee can also change with no new block.
  await everyPaid(t, async ({w, owner, input}) => {
    await w.runPaid(owner, input, 'record');
    w.node({networkFee: 2});
    const view = await w.preview(input), shown = w.decide(view);
    await w.refresh(owner, shown);
    const permit = await w.permit(view);
    await w.claim(owner, shown);
    await sendsOnce(w, {shown, permit});
  });
});

row('a refresh needs new content at a lower, equal or higher block', async t => {
  for (const referenceBlock of [4, 5, 6]) assert.equal(previewBehind({referenceBlock: 5}, {referenceBlock}), referenceBlock < 5);
  await everyPaid(t, async ({w, owner, input}) => {
    w.node({height: 5});
    const {shown} = await w.runPaid(owner, input, 'record');
    const before = w.journal.liveView().revision;
    const beforeSlot = structuredClone(w.section(owner).useIntents[input.purchaseId][slotOf(input)]);
    for (const height of [4, 5, 6]) {
      w.node({height});
      const repeat = w.decide(await w.preview(input));
      assert.deepEqual(repeat, shown);
      await refuses(w, SPENT, () => w.refresh(owner, repeat));
      assert.equal(w.journal.liveView().revision, before);
      assert.deepEqual(w.section(owner).useIntents[input.purchaseId][slotOf(input)], beforeSlot);
    }
    const refreshAt = async (height, networkFee) => {
      w.node({height, networkFee});
      const view = await w.preview(input), fresh = w.decide(view);
      await w.refresh(owner, fresh);
      const saved = JSON.parse(w.section(owner).useIntents[input.purchaseId][slotOf(input)].request).content;
      assert.deepEqual(saved, fresh.content);
      assert.equal(Object.hasOwn(saved.content, 'referenceBlock'), false);
      assert.equal(saved.content.debit.networkFeeDem, String(networkFee));
      return view;
    };
    await refreshAt(4, 2);
    await refreshAt(5, 3);
    const higherView = await refreshAt(6, 4), higher = higherView.shown;
    const permit = await w.permit(higherView);
    await w.claim(owner, higher);
    await sendsOnce(w, {shown: higher, permit});
  });
});

/** Read one paid write back in a new step and require every way to write it again to refuse with unchanged files, keys and sends. */
async function onlyReadsBack(w, purchase, shown, writeState, fresh) {
  const {content, originalRequest, operationId} = shown;
  assert.deepEqual(await w.guard.retained(shown), {operationId, content, originalRequest, writeState});
  w.node({height: 7});
  await w.journal.withLock(owner => w.step(owner, purchase, shown.approval, async () => {
    for (const call of [() => w.claim(owner, shown), () => w.refresh(owner, fresh), () => w.record(owner, shown), () => w.record(owner, fresh)])
      await refuses(w, SPENT, call);
    await refusesPhases(w, UNCLAIMED);
  }));
  w.reset();
}
/** Take a payment that was never claimed over in a new step of the same process: only its refresh passes, and nothing is signed or sent. */
async function takesOver(w, purchase, shown) {
  w.node({height: 7, networkFee: 2});
  const {shown: fresh} = await w.preview(shown), acts = () => ({...w.effects(), journal: null}), before = acts();
  await w.journal.withLock(owner => w.step(owner, purchase, shown.approval, async () => {
    for (const call of [() => w.claim(owner, shown), () => w.record(owner, shown), () => w.record(owner, fresh)]) await refuses(w, SPENT, call);
    await refusesPhases(w, UNCLAIMED);
    await w.refresh(owner, fresh);
    await refusesPhases(w, UNCLAIMED);
  }));
  assert.deepEqual(acts(), before);
  assert.deepEqual([(await w.guard.retained(fresh)).writeState, (await w.guard.retained(fresh)).content], ['approved', fresh.content]);
  w.reset();
  return fresh;
}
const failedSend = async (w, {shown, permit}, code, used) => {
  const {transactionSignatures, dispatches} = w.effects(), answer = await w.send(shown.originalRequest, permit, shown.material.feeCeilingOs), after = w.effects();
  assert.deepEqual([answer.success, answer.error.code], [false, code]);
  assert.deepEqual([after.transactionSignatures - transactionSignatures, after.dispatches - dispatches], used);
};
/** Every way a claimed write can stop: what happens after the permit, and the write state found later. */
const INTERRUPTIONS = {
  'before its claim': {last: 'permit', writeState: () => 'approved', stop() {}},
  'after its claim': {writeState: claimedAs, stop() {}},
  'by a fee change at a new block': {writeState: claimedAs, async stop(w, run) { w.node({height: 2, networkFee: 2}); await failedSend(w, run, 'paid_approval_mismatch', [0, 0]); }},
  'after its signature': {async stop(w, run) { w.node({unavailable: 'confirmTx'}); await failedSend(w, run, 'upstream_unavailable', [1, 0]); }},
  'after its send': {async stop(w, run) { w.node({unavailable: 'broadcastTx'}); await failedSend(w, run, 'outcome_unknown', [1, 1]); }},
  'by an uncertain claim': {last: 'permit', writeState: claimedAs, async stop(w, {shown}, owner, state) {
    state.armed = 'directory';
    await refuses(w, SYNC_FAULTS.directory, () => w.claim(owner, shown), {journal: false});
  }, uncertain: true},
};

row('A write that may have been signed is only read back', async t => {
  for (const {last, writeState = () => 'issued', uncertain, stop} of Object.values(INTERRUPTIONS)) for (const kind of PAID_KINDS) {
    const {state, fsImpl} = failingFs(), w = await createWorld(t, {fsImpl}), purchase = makePurchase();
    let shown, fresh;
    await paidStep(w, kind, async ({owner, input}) => {
      w.node({height: 7, networkFee: 2});
      ({shown: fresh} = await w.preview(input));
      w.node(null);
      const run = await w.runPaid(owner, input, last);
      ({shown} = run);
      await stop(w, run, owner, state);
      if (uncertain || last) return;
      for (const call of [() => w.claim(owner, shown), () => w.refresh(owner, fresh)]) await refuses(w, ISSUED, call);
      await refuses(w, SPENT, () => w.record(owner, shown));
    }, {purchase});
    w.reset();
    const isKept = kind === 'payment' && writeState(kind) === 'approved';
    if (isKept) shown = await takesOver(w, purchase, shown);
    else await onlyReadsBack(w, purchase, shown, writeState(kind), fresh);
    await w.reopen();
    await (isKept ? takesOver(w, purchase, shown) : onlyReadsBack(w, purchase, shown, writeState(kind), fresh));
  }
});

row('a stop right after the save of a claim leaves every mark of it together, and a stop right before leaves none', async t => {
  const images = [], stopped = Object.assign(new Error('stopped'), {code: 'stopped'});
  let copyFiles = null;
  const fsImpl = {...fs, renameSync(from, to) { copyFiles?.('before'); fs.renameSync(from, to); copyFiles?.('after'); }};
  for (const kind of PAID_KINDS) {
    const w = await createWorld(t, {fsImpl});
    await paidStep(w, kind, async ({owner, purchase, input}) => {
      const {shown} = await w.runPaid(owner, input, 'permit'), {revision} = savedMarks(w, input), isPayment = kind === 'payment';
      copyFiles = moment => {
        const directory = join(w.dir, `image-${images.length}`), taken = moment === 'after';
        fs.cpSync(join(w.dir, 'keys'), directory, {recursive: true});
        images.push({keystorePath: join(directory, 'wallet'), input: {purchaseId: purchase.id, approval: input.approval, kind},
          expected: {revision: taken ? revision + 1 : revision, slot: taken ? claimedAs(kind) : 'approved', entry: isPayment ? taken ? 'issued' : 'approved' : null,
            active: isPayment && taken ? purchase.id : null}});
      };
      w.onUpdate = () => { throw stopped; };
      await refuses(w, 'stopped', () => w.claim(owner, shown), {journal: false});
      copyFiles = null;
    });
  }
  assert.equal(images.length, 4, 'each claim is one save');
  // Another process that has only the files.
  const {status, stdout, stderr} = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'marks', JSON.stringify(images)],
    {encoding: 'utf8', env: {PATH: process.env.PATH, NODE_ENV: 'test'}});
  assert.equal(status, 0, stderr);
  assert.deepEqual(JSON.parse(stdout), images.map(({expected}) => expected));
});

row('a node that is down right before a claim changes nothing, and another purchase can claim once it is back', async t => {
  for (const kind of PAID_KINDS) {
    const w = await createWorld(t);
    await paidStep(w, kind, async ({owner, input}) => {
      const {shown} = await w.runPaid(owner, input, 'permit'), before = savedMarks(w, input);
      w.node({unavailable: true});
      const start = w.effects();
      await assert.rejects(w.claim(owner, shown), error => { assert.match(String(error.code), /unavailable|unreachable|rpc/); return true; });
      assert.deepEqual(w.effects(), start);
      assert.deepEqual([before.slot, before.entry, before.active], ['approved', kind === 'payment' ? 'approved' : null, null]);
    });
    w.reset();
    await paidStep(w, kind, async ({owner, input}) => sendsOnce(w, await w.runPaid(owner, input)));
  }
});

row('a payment claim is refused when its purchase entry is missing or not approved, or while another purchase is being paid', async t => {
  const w = await createWorld(t), claimRefused = (code, change) => paidStep(w, 'payment', async ({owner, purchase, input}) => {
    const {shown} = await w.runPaid(owner, input, 'permit');
    await w.journal.updateUnderOwner(owner, document => change(document, purchase.id));
    // The claim must find the revision it last saw, so the refusal comes from the entry and not from the change itself.
    await refuses(w, code, () => w.claim(owner, shown));
    assert.equal(savedMarks(w, input).slot, 'approved');
  });
  const refusal = 'purchase_journal_write_refused';
  await claimRefused(refusal, (document, id) => { delete document.entries[id]; });
  for (const payment of ['done', 'failed']) await claimRefused(refusal, (document, id) => { document.entries[id].payment = payment; });
  let first;
  // The second purchase starts before the first is paid, because the first keeps room for its result from then on.
  const second = makePurchase();
  await w.journal.withLock(owner => w.preparePaid(owner, second, 'payment'));
  await paidStep(w, 'payment', async ({owner, purchase, input}) => { await w.runPaid(owner, input); first = {purchase, input}; });
  await paidStep(w, 'payment', async ({owner, input}) => {
    const {shown} = await w.runPaid(owner, input, 'permit');
    await refuses(w, 'purchase_journal_active_holder_invalid', () => w.claim(owner, shown));
    assert.deepEqual([savedMarks(w, input).slot, savedMarks(w, input).entry], ['approved', 'approved']);
  }, {purchase: second, prepare: {approvals: [], entry: false}});
  assert.deepEqual({...savedMarks(w, first.input), revision: null}, {revision: null, active: first.purchase.id, entry: 'issued', slot: 'issued'});
});

row('a payee that leaves the allowed list after the approval or after the claim gets no signature or send, and a sent payment can still be read back', async t => {
  const leave = ({w}) => { w.allowed = new Set([OTHER_PAYEE]); };
  await savesRefuse(t, [[NOT_ALLOWED, leave], [NOT_ALLOWED, scope => { scope.w.onFence = () => leave(scope); }]]);
  await stopsSends(t, NOT_ALLOWED, leave, [['anchor-create', 'sign'], ...EVERY_PAYMENT_PHASE]);
  await everyPaid(t, async ({w, owner, input}) => {
    const run = await w.runPaid(owner, input);
    await sendsOnce(w, run);
    leave({w});
    const {writeState, originalRequest} = await w.guard.retained(input);
    assert.deepEqual({writeState, originalRequest}, {writeState: 'issued', originalRequest: run.shown.originalRequest});
  });
});

row('the newest list decides between the approval and the signature, and a payee refused at the approval needs a new one', async t => {
  for (const kind of PAID_KINDS) {
    const w = await createWorld(t), purchase = makePurchase(), {payee} = purchase.approval2, approval = kind === 'payment' ? 2 : 1;
    const allow = (...payees) => { w.allowed = new Set(payees); };
    allow(payee);
    await paidStep(w, kind, async ({owner, input}) => {
      const run = await w.runPaid(owner, input);
      await stopsAt(w, run, 'sign', NOT_ALLOWED, () => allow(OTHER_PAYEE));
      await refusesPhases(w, NOT_ALLOWED);
    }, {purchase});
    const next = await createWorld(t), other = next.add(makePurchase()), record = owner => next.guard['recordApproval' + approval](owner, other['approval' + approval]);
    await next.journal.withLock(async owner => {
      if (approval === 2) await next.guard.recordApproval1(owner, other.approval1);
      next.allowed = new Set([OTHER_PAYEE]);
      await refuses(next, NOT_ALLOWED, () => record(owner));
      next.allowed = new Set([payee]);
      await refuses(next, 'approval_binding_missing', () => next.step(owner, other, approval, assert.fail, {stages: []}));
    });
    await paidStep(next, kind, async ({owner, input}) => sendsOnce(next, await next.runPaid(owner, input)), {purchase: other});
  }
});

row('a signed approval proof does not let an unbound payment through', async t => {
  const w = await createWorld(t), unbound = () => { throw Object.assign(new Error(UNBOUND), {code: UNBOUND}); };
  await paidStep(w, 'payment', async ({owner, purchase, input, handle}) => {
    await w.sign(owner, await w.input(purchase, 'approval-proof'));
    const shown = w.decide(await w.preview(input));
    handle.stillCovers('payment');
    await refuses(w, UNBOUND, () => w.record(owner, shown));
    assert.equal(savedMarks(w, input).slot, null);
    assert.equal(w.permits, 0);
    await w.bindPayment(owner, purchase);
    await sendsOnce(w, await w.runPaid(owner, input));
  }, {prepare: {bind: false}});
  // From here only the lane's own answer changes, and the step still vouches for its stage.
  const loseBinding = ({w: world, input, handle}) => {
    world.onEgress = unbound;
    handle.stillCovers(input.approval === 2 ? 'payment' : 'anchor');
  };
  await savesRefuse(t, [[UNBOUND, loseBinding]]);
  await stopsSends(t, UNBOUND, loseBinding, [['anchor-create', 'sign'], ...EVERY_PAYMENT_PHASE]);
});

row('a new block keeps a payment approval bound to its amount and payee', async t => {
  const w = await createWorld(t);
  await paidStep(w, 'payment', async ({owner, input}) => {
    const {view, shown} = await w.runPaid(owner, input, 'record');
    w.node({height: 2});
    for (const change of [paidCopy.amount, paidCopy.receiver]) {
      const other = altered(shown, change);
      const next = await w.preview(other);
      assert.notDeepEqual(next.shown.content, shown.content);
      await refuses(w, 'paid_approval_mismatch', () => w.permit({...next, prepared: view.prepared}));
      await refuses(w, SPENT, () => w.refresh(owner, next.shown));
    }
  });
});

row('a new block keeps the account nonce, fee and expiry checks before a permit', async t => {
  for (const change of [{nonce: 1}, {networkFee: 2}, null]) await everyPaid(t, async ({w, owner, input}) => {
    const {view} = await w.runPaid(owner, input, 'record');
    w.node({height: 2, ...change});
    if (!change) w.now += 16 * MINUTE;
    await refuses(w, change ? 'paid_approval_stale' : 'paid_approval_expired', () => w.permit(view));
  });
});

row('a stop at the second CREATE check takes effect before the signature', async t => {
  const w = await createWorld(t);
  await paidStep(w, 'anchor-create', async ({owner, input}) => {
    const run = await w.runPaid(owner, input), before = w.effects(), {finalCheck} = w.guard;
    let checks = 0;
    w.guard = {...w.guard, finalCheck(scope) {
      if (scope.phase === 'sign' && ++checks === 2) w.stop();
      return finalCheck(scope);
    }};
    await failedSend(w, run, 'writes_stopped', [0, 0]);
    assert.deepEqual([checks, w.refusal?.code, w.effects().spent], [2, 'writes_stopped', before.spent]);
    assert.equal((await w.guard.retained(input)).writeState, 'claimed');
    await failedSend(w, run, 'paid_approval_used', [0, 0]);
  });
});

/** In a separate process: open each copy of the files and print what it says about its paid write. */
async function printMarks(images) {
  const found = [];
  for (const {keystorePath, input} of images) {
    // The stopped process also left its lock, which only a person removes. Reading needs none.
    found.push(marks(await createPurchaseJournal({keystorePath}).read(), input));
  }
  process.stdout.write(JSON.stringify(found));
}

if (process.argv[2] === 'marks') await printMarks(JSON.parse(process.argv[3]));
else if (process.argv[2] === 'rows') serveRows(rows[process.env.DACS_TEST_ACTIVATION_FIXTURE].map(({title, run}) => ({title, run(t) {
  // The rows before this one are done.
  disableUsedStorages();
  return run(t);
}})));
else for (const [activation, list] of Object.entries(rows)) describe(`with the ${activation} activation`, () => {
  let child;
  before(async () => { child = await startRows(import.meta.url, activation); });
  after(() => child?.stop());
  list.forEach(({title}, index) => test(title, () => child.run(index)));
});
