// Every row runs in a child process that loads the activation hook and the key probe before anything else, so it
// uses the real stop checks and counts real key calls. The parent lists one test per row and reports the child's answer.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import * as fs from 'node:fs';
import {after, before, describe, test} from 'node:test';
import {canonicalize, sha256Hex} from '@kynesyslabs/dacs';
import {PAID_WRITE_FEE_CEILING_OS} from '@kynesyslabs/dacs-client';
import {addBinding, addIntent, keptRequest, replaceReapprovalRound} from '../../src/approval-records.mjs';
import {createPurchaseJournal, PURCHASE_JOURNAL_MAX_BYTES} from '../../src/journal.mjs';
import {
  BUYER_ADDRESS, createWorld, DEM, makePurchase, MESSAGE_KINDS, MIDNIGHT, MINUTE, newPurchaseId, NOW, rebuildSaved, refuses,
  serveRows, START_KINDS, startRows,
} from './signer-world.mjs';

const PHASES = ['sign', 'confirmTx', 'broadcastTx'];
const OTHER_CLAIM = 'did:demos:agent:' + '7'.repeat(64), OTHER_PAYEE = '0x' + '7'.repeat(64);
const BAD_MATERIAL = 'approval_material_invalid', SPENT = 'approval_write_spent', UNKNOWN = 'approval_write_unknown';
const UNCOVERED = 'purchase_reservation_invalid', CONFLICT = 'purchase_journal_conflict';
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
  await everyKind(w, async ({purchase, sign}) => {
    w.now = purchase.approval1.expiresAt - 1;
    await sign();
  }, () => ({purchase: makePurchase({expiresAt: NOW + MINUTE})}));
  await everyKind(w, async ({purchase, sign}) => {
    w.now = purchase.approval1.expiresAt;
    await refuses(w, 'approval_expired', sign);
  }, () => ({purchase: makePurchase({expiresAt: NOW + MINUTE})}));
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
  }, () => ({purchase: makePurchase({expiresAt})}));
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
    }, {stages: []});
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
  }, () => ({purchase: makePurchase({expiresAt: NOW + 5}), deadlineAt: 1000}));
});

row('the monotonic clock passing the pass deadline during the use-intent write signs no message', async t => {
  const w = await createWorld(t);
  await everyKind(w, async ({sign}) => {
    w.onUpdate = () => { w.elapsed = 1000; };
    await refuses(w, 'unavailable', sign, {journal: false});
  }, () => ({deadlineAt: 1000}));
});

row("the binder fence runs inside the request's remaining deadline, and a fence answer after it signs no message and leaves the slot unused", async t => {
  const w = await createWorld(t);
  await everyKind(w, async ({owner, purchase, input, sign}) => {
    const reached = new Promise(resolve => { w.onFence = () => { resolve(); return new Promise(() => {}); }; });
    w.elapsed = 9_995;
    await refuses(w, 'unavailable', sign);
    await reached;
    w.elapsed = 0;
    w.onFence = () => { w.elapsed = 10_000; };
    await refuses(w, 'unavailable', () => w.request(input.walletRequest.message));
    assert.deepEqual(w.intents(owner, purchase), []);
    w.reset();
    w.trace.length = 0;
    await sign();
    assert.deepEqual(w.trace, ['bind', 'fence'], 'each use observes the network afresh, then checks that observation');
  }, () => ({deadlineAt: 10_000}));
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
    for (const paid of ['anchor-create', 'payment']) await refuses(w, UNKNOWN, () => w.guard.retained({...slot, kind: paid}));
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

const walletEntry = change => ({payment: 'approved', agreementAnchor: 'approved', termsHash: 'a'.repeat(64), state: 'reserved',
  reservation: randomUUID(), payee: OTHER_PAYEE, amountOs: '1', feeCeilingOs: '1', ...change});

row('An older purchase stays readable after the approval guard is added', async t => {
  const w = await createWorld(t), finished = randomUUID(), active = randomUUID();
  const older = createPurchaseJournal({keystorePath: w.keystorePath});
  await older.open();
  const saved = await older.update(document => {
    Object.assign(document, {active, purchases: {[finished]: {status: 'delivered'}, [active]: {status: 'paying'}},
      entries: {[finished]: walletEntry({payment: 'done'}), [active]: walletEntry({payment: 'issued'})}});
  });
  assert.ok(!Object.hasOwn(saved, 'approvals'));
  await w.reopen();
  assert.deepEqual(await w.journal.read(), saved);
  for (const purchaseId of [finished, active]) {
    await refuses(w, 'approval_intent_invalid', () => w.guard.retained({purchaseId, approval: 1, kind: 'delegation'}));
    await refuses(w, 'purchase_lane_owner_required', () => w.guard.requireOpenApproval({purchaseId, approval: 1}));
    await w.journal.withLock(owner => refuses(w, 'approval_binding_missing', () => w.step(owner, {id: purchaseId}, 1, assert.fail, {stages: []})));
  }
  await inStep(w, 1, async ({owner, purchase}) => { await w.sign(owner, await w.input(purchase, 'delegation')); });
  await w.reopen();
  const {active: holder, entries, purchases} = await w.journal.read();
  assert.deepEqual({holder, entries, purchases}, {holder: saved.active, entries: saved.entries, purchases: saved.purchases});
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
  });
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
    const {id} = purchase, approval = approvalOf(kind), begin = {purchaseId: id, operationId: id, approval, deadlineAt: 1000};
    await sign();
    assert.equal((await w.guard.retained({purchaseId: id, approval, kind})).request.message, input.walletRequest.message);
    assert.throws(() => w.guard.beginStep(owner, begin), {code: 'approval_step_active'});
    assert.throws(() => w.guard.beginStep(owner, {...begin, stillCovers: 'payment'}), TypeError);
    await refuses(w, 'purchase_lane_owner_required', () => w.guard.expect({}, input));
    left = {owner, input};
  });
  await refuses(w, 'approval_step_required', () => w.request(left.input.walletRequest.message));
  // A callback that ends without ending its step leaves nothing that signs, and the next owner can begin.
  const purchase = makePurchase(), {id} = purchase, begin = {purchaseId: id, operationId: id, approval: 1, deadlineAt: 1000};
  await w.journal.withLock(async owner => {
    await w.prepare(owner, purchase);
    assert.throws(() => w.guard.beginStep(left.owner, begin), {code: 'purchase_lane_owner_required'});
    assert.throws(() => w.guard.beginStep(owner, {...begin, operationId: 'other'}), {code: 'approval_binding_invalid'});
    for (const deadlineAt of [0, NaN, undefined]) assert.throws(() => w.guard.beginStep(owner, {...begin, deadlineAt}), {code: 'unavailable'});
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
        () => w.guard.beginStep(owner, {purchaseId: id, operationId: id, approval, deadlineAt: 1000}),
        () => w.guard['recordApproval' + approval](owner, purchase['approval' + approval])]) await refuses(w, 'wallet_closed', call);
    });
    w.reset();
    await w.reopen();
  }
});

row('Approval 2 refuses any fee ceiling except the installed one, and any purchase that differs from Approval 1', async t => {
  const w = await createWorld(t);
  await w.journal.withLock(async owner => {
    const {approval1, approval2} = makePurchase(), record = change => () => w.guard.recordApproval2(owner, {...approval2, ...change});
    await refuses(w, 'approval_binding_invalid', record({}));
    await w.guard.recordApproval1(owner, approval1);
    const ceiling = BigInt(PAID_WRITE_FEE_CEILING_OS);
    for (const change of [{feeCeilingOs: String(ceiling - 1n)}, {feeCeilingOs: String(ceiling + 1n)}, {feeCeilingOs: undefined}, {priceOs: '2'},
      {payee: OTHER_PAYEE}, {seller: OTHER_CLAIM}, {buyer: OTHER_CLAIM}, {jobId: 'other'}, {operationId: 'other'}, {address: OTHER_PAYEE}])
      await refuses(w, 'approval_binding_invalid', record(change));
    await record({})();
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
  });
  const {owner, input, purchase} = released, renewal = await w.renewal(purchase);
  await refuses(w, 'purchase_lane_owner_required', () => w.guard.recordReapproval(owner, renewal));
  await refuses(w, 'approval_step_required', () => w.request(input.walletRequest.message));
});

row('an open renewal passes the approval check past Approval 1’s expiry but refuses every transaction phase', async t => {
  const w = await createWorld(t), purchase = makePurchase({expiresAt: NOW + MINUTE}), {id} = purchase;
  await renewed(w, async ({owner, input}) => {
    w.now = NOW + 2 * MINUTE;
    w.guard.requireOpenApproval({purchaseId: id, approval: 'R'});
    for (const phase of PHASES) await refuses(w, 'approval_write_unclaimed', () => w.guard.finalCheck({phase}));
    await refuses(w, UNKNOWN, () => w.guard.finalCheck({phase: 'other'}));
    await refuses(w, 'approval_expired', () => w.guard.requireOpenApproval({purchaseId: id, approval: 1}));
    await w.sign(owner, input);
  }, {purchase});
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
  const [binding, reservation, intent] = [1, 2, 3].map(n => sizes[n] - sizes[n - 1]);
  await w.reopen();
  await w.journal.withLock(owner => assert.deepEqual(w.intents(owner, control), ['1:delegation']));
  // Fill the file until one approval and its reservation still fit, and the first use of that approval does not.
  const sizeOf = value => Buffer.byteLength(JSON.stringify(value)), entrySize = sizeOf({[randomUUID()]: walletEntry()}) - 1;
  const spare = 64, count = Math.floor((PURCHASE_JOURNAL_MAX_BYTES - fileSize() - binding - reservation - spare) / entrySize);
  await w.journal.update(document => { for (let n = 0; n < count; n++) document.entries[randomUUID()] = walletEntry(); });
  await w.journal.withLock(owner => w.prepare(owner, waiting, {approvals: [1]}));
  const full = await w.journal.read(), room = PURCHASE_JOURNAL_MAX_BYTES - fileSize();
  assert.ok(room >= 0 && room < Math.min(binding, intent), 'the approval fits, and neither its first use nor one more approval does');
  const tooLarge = error => {
    assert.deepEqual([error.message, error.code, error.cause],
      ['purchase journal update larger than 1048576 bytes', 'purchase_journal_invalid', undefined]);
    return true;
  };
  const input = await w.input(waiting, 'delegation');
  for (let round = 0; round < 2; round++) {
    const start = {...w.effects(), created: state.created};
    await w.journal.withLock(async owner => {
      await assert.rejects(w.guard.recordApproval1(owner, refused.approval1), tooLarge);
      await assert.rejects(w.step(owner, waiting, 1, () => w.sign(owner, input)), tooLarge);
      assert.deepEqual(w.intents(owner, waiting), []);
      assert.deepEqual(w.section(owner), {approvals: full.approvals, useIntents: full.useIntents});
    });
    assert.deepEqual({...w.effects(), created: state.created}, start);
    await w.reopen();
    assert.deepEqual(await w.journal.read(), full);
  }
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
    const start = {purchaseId: id, operationId: id, deadlineAt: 1000}, calls = [() => w.guard.recordReapproval(owner, renewal)];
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

if (process.argv[2] === 'rows') serveRows(rows[process.env.DACS_TEST_ACTIVATION_FIXTURE]);
else for (const [activation, list] of Object.entries(rows)) describe(`with the ${activation} activation`, () => {
  let child;
  before(async () => { child = await startRows(import.meta.url, activation); });
  after(() => child?.stop());
  list.forEach(({title}, index) => test(title, () => child.run(index)));
});
