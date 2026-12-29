// Finished approvals move from the purchase journal to a second file. These tests use the real journal, records, ledger, lane and guard on
// real files. No key, network, sleep or wall clock.
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import * as fs from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, join} from 'node:path';
import {after, before, test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {sha256Hex} from '@kynesyslabs/dacs';
import {
  addBinding, addIntent, closeSlots, keptRequest, markIssued, MAX_APPROVAL_SECTION_BYTES, movedApprovals, operationIsOver, replaceReapprovalRound,
} from '../../src/approval-records.mjs';
import {archivableStages} from '../../src/journal.mjs';
import {approvalsOf, completed, DAY, filesOf, fillTo, finish, idOf, leaveRoom, openWorld, paidRequest, START, useUp} from './approval-archive-child.mjs';

const childFile = fileURLToPath(new URL('./approval-archive-child.mjs', import.meta.url));
const TRIGGER = 524_288;
/** The base files: the first purchase has moved, four finished ones and a running one are in the journal, and the last is new. */
const MOVED = idOf(1), FINISHED = [2, 3, 4, 5].map(idOf), RUNNING = idOf(6), NEW = idOf(7);
const LARGE = {padding: 60_000};
const refusal = code => ({code});
const invalid = refusal('approval_archive_invalid'), missing = refusal('approval_archive_missing'), conflict = refusal('approval_archive_conflict');
const transition = refusal('approval_transition_invalid'), closed = refusal('approval_binding_closed'), unbound = refusal('approval_binding_missing');

function directory(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'approval-archive-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}
let base, original;
const copyOfBase = t => { const dir = directory(t); fs.cpSync(base, dir, {recursive: true}); return dir; };
const text = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
/** The text of both files. */
const both = dir => { const {journal, archive} = filesOf(dir); return [text(journal), text(archive)]; };
const parsed = dir => both(dir).map(value => value === null ? null : JSON.parse(value));
const pairOf = ({approvals, useIntents = {}}, id) => ({approvals: approvals[id], useIntents: useIntents[id] ?? {}});
const locked = (w, work) => w.journal.withLock(work);
const moveAll = w => locked(w, owner => w.journal.archiveApprovals(owner, () => true));
const bind = (id, approval = 1, options) => section => addBinding(section, {purchaseId: id, approval, binding: approvalsOf(id, options)[`approval${approval}`]});
const approve = (w, id, ...rest) => locked(w, owner => w.journal.updateApprovals(owner, bind(id, ...rest)));
/** Require one refusal that leaves both files as they were. */
async function refuses(dir, expected, action) {
  const start = both(dir);
  await assert.rejects(async () => action(), expected);
  assert.deepEqual(both(dir), start);
}
const temporary = dir => fs.readdirSync(dir).filter(name => name.endsWith('.tmp'));

before(async () => {
  base = fs.mkdtempSync(join(tmpdir(), 'approval-archive-base-'));
  const w = await openWorld(base);
  await locked(w, async owner => {
    for (const id of [MOVED, ...FINISHED]) {
      await w.journal.updateApprovals(owner, bind(id, 1, LARGE));
      await useUp(w.journal, owner, id, LARGE);
    }
    const {approvals, useIntents} = w.journal.approvalView(owner);
    original = Object.fromEntries([MOVED, ...FINISHED].map(id => [id, structuredClone(pairOf({approvals, useIntents}, id))]));
    assert.equal(await w.journal.archiveApprovals(owner, id => id === MOVED), 1);
    await w.journal.updateApprovals(owner, bind(RUNNING, 1, LARGE));
  });
  assert.ok(fs.statSync(filesOf(base).journal).size > TRIGGER);
});
after(() => fs.rmSync(base, {recursive: true, force: true}));

/** After everything finished has moved: each purchase once with its first bytes, no second use, and room for a new one. */
async function checkMoved(w) {
  const [document, archive] = parsed(w.dir);
  assert.deepEqual(archive, {version: 1, moved: original});
  assert.deepEqual(Object.keys(document.approvals), [RUNNING]);
  assert.equal(document.approvalArchive, sha256Hex(both(w.dir)[1]));
  for (const id of [MOVED, FINISHED[0]]) await refuses(w.dir, closed, () => approve(w, id));
  await approve(w, NEW);
}

test('the approval record refuses at its bound without the move and never fills with it', async t => {
  // Every save checks the whole journal, so a few large purchases fill it much sooner than many small ones.
  const size = dir => fs.statSync(filesOf(dir).journal).size;
  const record = (w, id) => locked(w, owner => finish(w, owner, id, LARGE));
  const without = await openWorld(directory(t), {overrides: () => ({archiveApprovals: async () => 0})});
  let count = 0;
  for (;; count++) {
    try { await record(without, idOf(count + 1)); } catch (error) { assert.equal(error.code, 'purchase_history_full', error.stack); break; }
  }
  assert.ok(count > 0);

  const w = await openWorld(directory(t)), total = 3 * count;
  for (let n = 1; n <= total; n++) {
    if (n % 5 === 0) w.now += DAY;
    await record(w, idOf(n));
    assert.ok(size(w.dir) <= MAX_APPROVAL_SECTION_BYTES, `the journal has ${size(w.dir)} bytes after purchase ${n}`);
  }
  for (const n of [1, count, total])
    await assert.rejects(locked(w, owner => w.guard.recordApproval1(owner, approvalsOf(idOf(n), {now: w.now}).approval1)), closed);
  const [document, {moved}] = parsed(w.dir);
  assert.deepEqual([...Object.keys(moved), ...Object.keys(document.approvals)].sort(), Array.from({length: total}, (_, n) => idOf(n + 1)));
});

/** Start one child on `dir`. `ended` resolves its last message and how it ended. */
function start(...args) {
  const child = fork(childFile, args.map(String)), exited = once(child, 'exit');
  let answer;
  child.on('message', message => { if (message !== 'locked') answer = message; });
  return {child, ended: exited.then(([status, signal]) => ({answer, status, signal}))};
}

test('a kill at every file step leaves each approval in a file and the next run finishes', async t => {
  const seen = new Set(), clean = {answer: {moved: FINISHED.length}, status: 0, signal: null};
  async function stopBefore(step) {
    const dir = copyOfBase(t), result = await start('kill', dir, step).ended;
    if (result.signal === null) assert.deepEqual(result, clean);
    else assert.equal(result.signal, 'SIGKILL');
    const [document, {moved}] = parsed(dir);
    for (const [id, records] of Object.entries(original)) {
      const copies = [moved[id], document.approvals[id] && pairOf(document, id)].filter(Boolean);
      assert.ok(copies.length > 0, `${id} is lost when stopped before step ${step}`);
      for (const copy of copies) assert.deepEqual(copy, records);
    }
    seen.add([FINISHED[0] in moved, FINISHED[0] in document.approvals].join());
    // The stopped process left its lock, which only a person removes.
    fs.rmSync(filesOf(dir).lock, {force: true});
    const w = await openWorld(dir);
    await moveAll(w);
    await checkMoved(w);
    return result.signal === null;
  }
  // Two at a time, until a child ends by itself.
  for (let step = 1; !(await Promise.all([stopBefore(step), stopBefore(step + 1)])).includes(true); step += 2);
  // Before the archive, between the two files, and after the journal.
  assert.deepEqual([...seen].sort(), ['false,true', 'true,false', 'true,true']);
});

test('of two processes one moves the approvals and the other changes nothing', async t => {
  const dir = copyOfBase(t), first = start('race', dir);
  await once(first.child, 'message');
  const files = both(dir);
  assert.deepEqual((await start('race', dir).ended).answer, {code: 'journal_locked'});
  assert.deepEqual(both(dir), files);
  first.child.send('go');
  assert.deepEqual((await first.ended).answer, {moved: FINISHED.length});
  await checkMoved(await openWorld(dir));
});

test('a plain deletion of a finished approval is still refused', async t => {
  const dir = copyOfBase(t), w = await openWorld(dir);
  const drop = document => { for (const id of FINISHED.slice(0, 1)) { delete document.approvals[id]; delete document.useIntents[id]; } };
  async function check() {
    await refuses(dir, transition, () => locked(w, owner => w.journal.updateUnderOwner(owner, drop)));
    await w.journal.read();
    await refuses(dir, transition, () => w.journal.update(drop));
    await refuses(dir, transition, () => locked(w, owner => w.journal.updateApprovals(owner, ({approvals, useIntents}) => {
      const next = structuredClone({approvals, useIntents});
      drop(next);
      return next;
    })));
  }
  await check();
  await locked(w, owner => w.journal.archiveApprovals(owner, id => id === FINISHED[3]));
  await check();
});

/** Leave `ids` in both files, as a stop between the two writes does, and return the journal change that finishes `finished`. */
function cutShort(dir, ids, finished = ids) {
  const [document, {moved}] = parsed(dir), {archive} = filesOf(dir);
  fs.writeFileSync(archive, movedApprovals(document, {moved}, ids).text);
  return movedApprovals(document, {moved: JSON.parse(text(archive)).moved}, finished).members;
}

test('only the exact move passes the journal hook', async t => {
  const [first, second] = FINISHED, forged = 'a'.repeat(64);
  async function arm(prepare, expected = transition) {
    const dir = copyOfBase(t), change = prepare(dir), w = await openWorld(dir);
    const commit = () => locked(w, owner => w.journal.updateUnderOwner(owner, document => { change(document); }));
    if (expected) await refuses(dir, expected, commit);
    else await commit();
    return parsed(dir);
  }
  const apply = members => document => { Object.assign(document, members); };
  const sealed = dir => JSON.parse(text(filesOf(dir).journal)).approvalArchive;
  // A new seal with a deletion, and an archive that never got the purchase.
  await arm(dir => { const [document, archive] = parsed(dir); return apply(movedApprovals(document, archive, [first]).members); });
  await arm(dir => {
    const [document] = parsed(dir), {journal, archive} = filesOf(dir);
    fs.rmSync(archive);
    delete document.approvalArchive;
    fs.writeFileSync(journal, JSON.stringify(document));
    return apply(movedApprovals(document, {moved: {}}, [first]).members);
  });
  await arm(() => document => { delete document.approvalArchive; });
  await arm(() => document => { document.approvalArchive = forged; });
  await arm(dir => apply({...cutShort(dir, [first]), approvalArchive: forged}));
  await arm(dir => apply({...cutShort(dir, [first]), approvalArchive: sealed(dir)}));
  // The seal counts a purchase that the journal still holds.
  await arm(dir => apply({...cutShort(dir, [first, second], [first]), approvalArchive: sha256Hex(text(filesOf(dir).archive))}));
  // The move also changes another purchase.
  await arm(dir => {
    const members = cutShort(dir, [first]), closedRevision = parsed(dir)[0].revision + 1;
    return apply({...members, ...closeSlots(members, {purchaseId: RUNNING, approval: 1, closedRevision})});
  });
  await arm(dir => { const members = cutShort(dir, [first]); return apply({...members, ...bind(NEW)(members)}); });
  // One approval of the purchase is still open.
  await arm(dir => apply(cutShort(dir, [RUNNING])));
  // The exact moves pass: one purchase, and one of two that an earlier run left in both files.
  assert.deepEqual(Object.keys((await arm(dir => apply(cutShort(dir, [first])), null))[1].moved), [MOVED, first]);
  const [document, {moved}] = await arm(dir => apply(cutShort(dir, [first, second], [first])), null);
  assert.deepEqual([Object.keys(moved), first in document.approvals, second in document.approvals], [[MOVED, first, second], false, true]);
});

test('a purchase that a cut-short move left in both files stays in the archive when it is no longer selected', async t => {
  const dir = copyOfBase(t), [first, second] = FINISHED;
  cutShort(dir, [first, second]);
  const w = await openWorld(dir);
  assert.equal(await locked(w, owner => w.journal.archiveApprovals(owner, id => id !== second)), 3);
  const [document, {moved}] = parsed(dir);
  assert.deepEqual(moved, original);
  assert.deepEqual(Object.keys(document.approvals).sort(), [second, RUNNING]);
  // It has not left the journal, so it is not reported as moved, and a later run finishes it.
  await locked(w, owner => assert.equal(w.journal.archivedApproval(owner, second), null));
  await approve(w, NEW, 1, LARGE);
  await approve(w, idOf(8), 1, LARGE);
  await locked(w, owner => fillAbove(w, owner));
  assert.equal(await moveAll(w), 1);
  assert.deepEqual(parsed(dir)[1].moved, original);
  assert.ok(!(second in parsed(dir)[0].approvals));
});
/** Add running purchases until the journal is above the size at which a move starts. */
async function fillAbove(w, owner) {
  for (let n = 9; fs.statSync(filesOf(w.dir).journal).size <= TRIGGER; n++) await w.journal.updateApprovals(owner, bind(idOf(n), 1, LARGE));
}

test('a missing, damaged, foreign, older or conflicting archive refuses new purchases and leaves running ones alone', async t => {
  const rewrite = change => ({archive}) => fs.writeFileSync(archive, change(text(archive)));
  const withMoved = change => rewrite(value => { const {moved} = JSON.parse(value); change(moved); return JSON.stringify({version: 1, moved}); });
  const swapFirst = closedRevision => dir => {
    cutShort(dir, [FINISHED[0]]);
    withMoved(moved => { moved[FINISHED[0]].approvals[1].closedRevision = closedRevision; })(filesOf(dir));
  };
  const arms = {
    'no file': [missing, dir => fs.rmSync(filesOf(dir).archive)],
    'a directory': [invalid, dir => { const {archive} = filesOf(dir); fs.rmSync(archive); fs.mkdirSync(archive); }],
    empty: [invalid, dir => rewrite(() => '')(filesOf(dir))],
    cut: [invalid, dir => rewrite(value => value.slice(0, -100))(filesOf(dir))],
    'one byte changed': [invalid, dir => rewrite(value => value.replace('xxx', 'xyx'))(filesOf(dir))],
    'one byte added': [invalid, dir => rewrite(value => value + ' ')(filesOf(dir))],
    'an entry removed': [invalid, dir => withMoved(moved => { delete moved[MOVED]; })(filesOf(dir))],
    'an entry added': [invalid, dir => withMoved(moved => { moved[NEW] = moved[MOVED]; })(filesOf(dir))],
    'of another wallet': [invalid, dir => withMoved(moved => { moved[idOf(99)] = moved[MOVED]; delete moved[MOVED]; })(filesOf(dir))],
    'other bytes in both files': [conflict, swapFirst(1)],
  };
  for (const [name, [expected, damage]] of Object.entries(arms)) await t.test(name, async st => {
    const dir = copyOfBase(st), {archive, journal} = filesOf(dir), good = text(archive), start = text(journal);
    damage(dir);
    const w = await openWorld(dir);
    for (const id of [NEW, MOVED]) await assert.rejects(approve(w, id), expected);
    await assert.rejects(moveAll(w), expected);
    await assert.rejects(locked(w, async owner => w.journal.archivedApproval(owner, MOVED)), expected);
    assert.deepEqual(temporary(dir), []);
    assert.equal(text(journal), start);
    // The running purchase gets its next approval.
    await approve(w, RUNNING, 2);
    fs.rmSync(archive, {recursive: true, force: true});
    fs.writeFileSync(archive, good);
    await assert.rejects(approve(w, MOVED), closed);
    await approve(w, NEW);
  });

  await t.test('an older copy', async st => {
    const dir = copyOfBase(st), {archive} = filesOf(dir), older = text(archive), w = await openWorld(dir);
    await moveAll(w);
    fs.writeFileSync(archive, older);
    for (const id of [NEW, MOVED, FINISHED[0]]) await refuses(dir, invalid, () => approve(w, id));
    await approve(w, RUNNING, 2);
  });

  await t.test('an older journal with a newer archive', async st => {
    // The purchases closed in the older journal have the same bytes in both files, so they move again.
    const dir = copyOfBase(st), {journal, archive} = filesOf(dir), older = text(journal), w = await openWorld(dir);
    await moveAll(w);
    fs.writeFileSync(journal, older);
    const again = await openWorld(dir);
    assert.equal(await moveAll(again), FINISHED.length);
    await checkMoved(again);
    // A purchase that was still open in the older journal has other bytes now.
    const document = JSON.parse(older), {moved} = JSON.parse(text(archive)), copy = structuredClone(pairOf(document, RUNNING));
    Object.assign(copy.approvals[1], {closed: true, closedRevision: document.revision + 1});
    fs.writeFileSync(journal, older);
    fs.writeFileSync(archive, JSON.stringify({version: 1, moved: {...moved, [RUNNING]: copy}}));
    await refuses(dir, conflict, async () => approve(await openWorld(dir), NEW));
    // And one it never held is a purchase the journal's seal does not know.
    fs.writeFileSync(archive, JSON.stringify({version: 1, moved: {...moved, [NEW]: copy}}));
    await refuses(dir, invalid, async () => approve(await openWorld(dir), NEW));
  });

  await t.test('no file and no seal', async st => {
    const dir = directory(st), w = await openWorld(dir);
    await approve(w, NEW);
    assert.equal(text(filesOf(dir).archive), null);
  });
});

/** node:fs with one failing call. `at` names the archive's own step, or the journal's sync of the directory. */
function faultyFs(archive, at) {
  const kinds = new Map(), state = {armed: true, renames: 0, reads: 0};
  const fail = kind => {
    if (kind !== at || !state.armed) return;
    state.armed = false;
    throw Object.assign(new Error('EIO'), {code: 'EIO'});
  };
  const own = path => typeof path === 'string' && path.startsWith(archive) && path.endsWith('.tmp');
  return {state, fsImpl: {...fs,
    openSync(path, ...rest) {
      if (own(path)) fail('open');
      const fd = fs.openSync(path, ...rest);
      kinds.set(fd, own(path) ? 'file' : fs.fstatSync(fd).isDirectory() ? 'directory' : 'other');
      return fd;
    },
    writeSync(fd, ...rest) { if (kinds.get(fd) === 'file') fail('write'); return fs.writeSync(fd, ...rest); },
    fsyncSync(fd) {
      if (kinds.get(fd) === 'file') fail('fsync');
      if (kinds.get(fd) === 'directory') fail(['none', 'directory fsync', 'journal directory fsync'][state.renames]);
      return fs.fsyncSync(fd);
    },
    renameSync(from, to) {
      if (own(from)) fail('rename');
      fs.renameSync(from, to);
      state.renames++;
    },
    readFileSync(path, ...rest) { if (path === archive && ++state.reads === 2) fail('read back'); return fs.readFileSync(path, ...rest); },
  }};
}

test('a failed archive write leaves the journal unchanged and the next run finishes', async t => {
  const failed = cause => ({code: 'approval_archive_write_failed', cause: {code: cause}});
  const uncertain = 'purchase_journal_commit_uncertain';
  for (const [at, {code, cause}] of Object.entries({
    open: failed('EIO'), write: failed('EIO'), fsync: failed('EIO'), rename: failed('EIO'), 'directory fsync': failed(uncertain),
    'read back': {code: 'approval_archive_invalid', cause: {code: 'EIO'}}, 'journal directory fsync': {code: uncertain, cause: {code: 'EIO'}},
  })) await t.test(at, async st => {
    const dir = copyOfBase(st), {journal, archive} = filesOf(dir), start = text(journal), {state, fsImpl} = faultyFs(archive, at);
    const w = await openWorld(dir, {fsImpl});
    state.renames = 0;
    await assert.rejects(moveAll(w), error => {
      assert.deepEqual([error.code, error.cause?.code], [code, cause.code], error.stack);
      return true;
    });
    assert.equal(state.armed, false);
    if (at !== 'journal directory fsync') assert.equal(text(journal), start);
    assert.deepEqual(temporary(dir), []);
    const again = await openWorld(dir);
    await moveAll(again);
    await checkMoved(again);
  });
});

test('a moved approval is found by its readers and can never be used again', async t => {
  const dir = copyOfBase(t), w = await openWorld(dir), write = paidRequest(MOVED, 'payment'), {approval1, approval2} = approvalsOf(MOVED, LARGE);
  const renewal = {round: 1, operationId: MOVED, seller: approval1.seller, listingPin: approval1.listingPin, jobId: approval1.jobId,
    sessionPublicKey: 'a'.repeat(64), messageSha256: 'b'.repeat(64), expiresAt: START + 1};
  const update = (world, change) => locked(world, owner => world.journal.updateApprovals(owner, change));
  const frozen = value => { if (value && typeof value === 'object') { assert.ok(Object.isFrozen(value)); Object.values(value).forEach(frozen); } };
  let dead;
  async function check(world) {
    await locked(world, async owner => {
      dead = owner;
      const found = world.journal.archivedApproval(owner, MOVED);
      assert.deepEqual(found, original[MOVED]);
      frozen(found);
      for (const id of [NEW, RUNNING, FINISHED[0], 'toString']) assert.equal(world.journal.archivedApproval(owner, id), null);
      assert.ok(!(MOVED in world.journal.approvalView(owner).approvals));
    });
    assert.throws(() => world.journal.archivedApproval(dead, MOVED), {code: 'purchase_lane_owner_required'});
    await refuses(dir, {code: 'purchase_lane_owner_required'}, () => world.journal.archiveApprovals(dead, () => true));
    for (const [expected, change] of [
      [closed, bind(MOVED, 1, LARGE)], [closed, bind(MOVED)], [closed, bind(MOVED, 2, LARGE)],
      [unbound, section => replaceReapprovalRound(section, {purchaseId: MOVED, binding: renewal})],
      [unbound, section => addIntent(section, {purchaseId: MOVED, slot: write.slot, kept: keptRequest(write)})],
      [unbound, section => markIssued(section, {purchaseId: MOVED, slot: write.slot})],
    ]) await refuses(dir, expected, () => update(world, change));
    // The guard refuses the same through its own calls.
    const through = call => refuses(dir, {code: call[0]}, () => locked(world, owner => call[1](owner)));
    await through([closed.code, owner => world.guard.recordApproval1(owner, approval1)]);
    await through(['approval_binding_invalid', owner => world.guard.recordApproval2(owner, approval2)]);
    for (const approval of [1, 2]) await through([unbound.code, owner => world.guard.beginStep(owner, {purchaseId: MOVED, operationId: MOVED, approval, deadlineAt: START + 1})]);
    assert.equal(world.guard.lastRefusal(MOVED).code, unbound.code);
  }
  await check(w);
  await check(await openWorld(dir));
  await moveAll(w);
  await locked(w, owner => { for (const id of Object.keys(original)) assert.deepEqual(w.journal.archivedApproval(owner, id), original[id]); });
});

test('the guard moves only purchases that are over', async t => {
  const dir = directory(t), w = await openWorld(dir), stage = change => completed({state: {protocol: change}});
  const arms = {
    finished: {settle: w.settle}, 'a finished purchase without a protocol': {operation: {status: 'settled_verified', terms: {}}}, cancelled: {operation: {status: 'cancelled'}},
    'its payment is not released': {stages: ['anchor'], stays: true}, 'its payment is uncertain': {operation: {status: 'payment_uncertain'}, stays: true},
    'its delivery is not finished': {operation: stage({stage: 'delivered'}), stays: true},
    'its paid delivery was rejected': {operation: stage({stage: 'delivery-rejected', delivery: null})},
    'its protocol state is missing': {operation: completed({state: {}}), stays: true},
    'its copy is not read back': {operation: stage({stage: 'completed', bundle: {buyerCopyReadBack: false}}), stays: true},
    'its saved purchase cannot be read': {operation: () => { throw new Error('unreadable'); }, stays: true},
    'its saved purchase is absent': {operation: null, stays: true}, 'its issued writes have no debit': {reserve: false, stays: true},
    'delivery read back without a completed buyer copy': {operation: stage({stage: 'delivered', delivery: {status: 'delivered'},
      nativeEvidence: {status: 'native-evidence-read-back', nativeReadback: 'present', deliveryReadback: {disposition: 'present'}}}), stays: true},
  };
  const ids = Object.keys(arms).map((_, n) => idOf(n + 1)), next = idOf(ids.length + 1), staying = ids.filter((_, n) => Object.values(arms)[n].stays);
  await locked(w, async owner => { for (const [n, options] of Object.values(arms).entries()) await finish(w, owner, ids[n], options); });
  await fillTo(w.journal, TRIGGER + 1);
  const firstRevision = parsed(dir)[0].approvals[ids[0]][2].closedRevision;
  Object.assign(w, {asked: [], ledgerReads: 0});
  await locked(w, owner => w.guard.recordApproval1(owner, approvalsOf(next).approval1));
  const [document, {moved}] = parsed(dir);
  assert.deepEqual(Object.keys(moved).sort(), ids.filter(id => !staying.includes(id)));
  assert.deepEqual(Object.keys(document.approvals).sort(), [...staying, next].sort());
  assert.equal(w.ledgerReads, 1, 'one read of the ledger serves every purchase of a move');
  // A repeated close of a moved approval gives its first revision and writes nothing.
  const start = both(dir), close = approval => locked(w, owner => w.guard.closeBinding(owner, {purchaseId: ids[0], approval}));
  for (const approval of [1, 2]) assert.deepEqual(await close(approval), {revision: firstRevision});
  await assert.rejects(close('R'), unbound);
  await assert.rejects(close(3), {code: 'approval_write_unknown'});
  assert.deepEqual(both(dir), start);
});

test('the rule for a purchase that is over knows every end status of the installed SDK', async () => {
  const {PURCHASE_TERMINAL_STATUSES} = await import(new URL('./purchases.mjs', import.meta.resolve('@kynesyslabs/dacs-client')).href);
  for (const status of PURCHASE_TERMINAL_STATUSES) assert.equal(operationIsOver({status, terms: {}}), true, status);
  for (const status of ['awaiting_approval', 'agreement_pending', 'payment_uncertain', 'payment_reported', 'a later status', undefined])
    assert.equal(operationIsOver({status, terms: {}}), false, String(status));
  for (const operation of [undefined, null, {}, {status: 'settled_verified', terms: {protocol: {}}}]) assert.equal(operationIsOver(operation), false);
  for (const [stage, over] of Object.entries({'agreement-rejected': true, 'claim-rejected': true, 'evidence-rejected': true, 'delivery-rejected': true,
    'bundle-rejected': true, completed: false, delivered: false, 'delivery-ready': false, 'payment-evidenced': false, 'awaiting-countersignature': false}))
    assert.equal(operationIsOver(completed({state: {protocol: {stage}}})), over, stage);
  assert.equal(operationIsOver(completed()), true);
});

test('a journal without a seal opens and stays as it is', async t => {
  const dir = directory(t), {journal, archive} = filesOf(dir), w = await openWorld(dir);
  await approve(w, RUNNING);
  const start = text(journal);
  assert.ok(!('approvalArchive' in JSON.parse(start)));
  const again = await openWorld(dir);
  assert.equal(text(journal), start);
  await approve(again, NEW);
  assert.equal(text(archive), null);
  for (const seal of ['a'.repeat(63), 'A'.repeat(64), 7, null]) {
    fs.writeFileSync(journal, JSON.stringify({...JSON.parse(start), approvalArchive: seal}));
    await assert.rejects(openWorld(dir), {code: 'purchase_journal_unreadable'}, String(seal));
  }
  const moved = filesOf(base);
  assert.equal(fs.statSync(moved.archive).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(base).filter(name => name.startsWith('wallet.')).sort(),
    [moved.archive, moved.journal, moved.keystore + '.purchase-initialized'].map(file => basename(file)).sort());
});

test('the purchase room is made for never counts as movable', async t => {
  const dir = copyOfBase(t), w = await openWorld(dir), target = FINISHED[0], others = FINISHED.slice(1);
  await locked(w, owner => leaveRoom(w.journal, owner, target, {bound: 'file', short: 1}));
  const [beforeDoc] = parsed(dir);
  assert.equal(archivableStages(beforeDoc, target, target), null);
  assert.deepEqual(archivableStages(beforeDoc, target, NEW), ['anchor', 'payment']);
  // A resolution that is not finished keeps the purchase out of the archive. A finished one, and one of another purchase, do not.
  const resolving = (purchaseId, state) => archivableStages({...beforeDoc, resolutionAudit: [{purchaseId, state}]}, target, NEW);
  assert.deepEqual([resolving(target, 'pending'), resolving(target, 'done'), resolving(NEW, 'pending')], [null, ['anchor', 'payment'], ['anchor', 'payment']]);
  assert.equal(archivableStages({...beforeDoc, resolutionAudit: null}, target, NEW), null);
  assert.equal(await locked(w, owner => w.journal.archiveApprovals(owner, () => true, target)), others.length);
  const [afterDoc, {moved}] = parsed(dir);
  assert.ok(target in afterDoc.approvals);
  assert.deepEqual(Object.keys(moved).sort(), [MOVED, ...others].sort());
  await locked(w, owner => assert.equal(w.journal.archivedApproval(owner, target), null));
});
