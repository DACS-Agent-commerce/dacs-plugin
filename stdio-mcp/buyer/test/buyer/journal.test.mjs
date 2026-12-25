import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setImmediate as nextTurn} from 'node:timers/promises';
import * as fs from 'node:fs';
import {mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, statSync, utimesSync, readdirSync, realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {randomBytes, randomUUID} from 'node:crypto';
import {inspect} from 'node:util';
import {addBinding, addIntent, closeSlots, keptRequest} from '../../src/approval-records.mjs';
import * as journalModule from '../../src/journal.mjs';
import {approvalsOf, fillTo, paidRequest} from './approval-archive-child.mjs';
import {openStore} from './store-fixture.mjs';

const {createPurchaseJournal, durableWrite, validateJournal, JOURNAL_RECORD_SCHEMA, PURCHASE_JOURNAL_MAX_BYTES} = journalModule;
const EMPTY = {version: 3, revision: 0, active: null, entries: {}};
const STORE = {identity: '0123456789abcdef'.repeat(2)};
/** A new purchase ID in the client's form. */
const newId = () => 'pur_' + randomBytes(12).toString('base64url');
const entry = (over = {}) => ({payment: 'approved', agreementAnchor: 'approved', ...over});
const withWrite = (key, state) => entry({[key]: state});

/** node:fs that records fsync targets and fails one armed call (a write fails after writing half its bytes). */
function faultyFs() {
  const opened = new Map(), fsyncs = [];
  let armed = null;
  const eio = () => Object.assign(new Error('injected EIO'), {code: 'EIO'});
  const trips = (kind, target) => {
    if (!armed || armed.kind !== kind || !armed.match(target)) return false;
    if (armed.skip-- > 0) return false;
    armed = null; return true;
  };
  return {
    fsyncs,
    arm(kind, match, skip = 0) { armed = {kind, match: typeof match === 'string' ? p => p === match : p => match.test(p), skip}; },
    fs: {...fs,
      openSync(target, ...rest) { const fd = fs.openSync(target, ...rest); opened.set(fd, target); return fd; },
      writeSync(fd, buffer, offset, length, position) {
        if (trips('write', opened.get(fd))) { fs.writeSync(fd, buffer, offset, Math.floor(length / 2)); throw eio(); }
        return fs.writeSync(fd, buffer, offset, length, position);
      },
      fsyncSync(fd) { fsyncs.push(opened.get(fd)); if (trips('fsync', opened.get(fd))) throw eio(); return fs.fsyncSync(fd); },
      renameSync(from, to) { if (trips('rename', from)) throw eio(); return fs.renameSync(from, to); },
      readSync(fd, ...rest) { if (trips('read', opened.get(fd))) throw eio(); return fs.readSync(fd, ...rest); },
    },
  };
}

function setup(t, fsImpl) {
  const dir = mkdtempSync(join(tmpdir(), 'purchase-journal-')); t.after(() => rmSync(dir, {recursive: true, force: true}));
  const keystorePath = join(dir, 'ks.json'); writeFileSync(keystorePath, '{}');
  const base = realpathSync(keystorePath);
  const paths = {journal: `${base}.purchases.json`, marker: `${base}.purchase-initialized`, lock: `${base}.purchase-lock`, directory: dirname(base)};
  const another = (other = fsImpl) => createPurchaseJournal({keystorePath, ...(other ? {fsImpl: other} : {})});
  return {dir, keystorePath, paths, another, journal: another(), onDisk: () => JSON.parse(readFileSync(paths.journal, 'utf8'))};
}
const temps = dir => readdirSync(dir).filter(name => name.endsWith('.tmp'));

test('open() creates the 0600 journal and init marker exactly once; nothing is touched by construction', async t => {
  const h = setup(t);
  assert.deepEqual(readdirSync(h.dir), ['ks.json']);
  const [j, other] = await Promise.all([h.journal.open(), h.another().open()]);
  assert.deepEqual([j, other], [EMPTY, EMPTY]);
  assert.ok(Object.isFrozen(j) && Object.isFrozen(j.entries));
  assert.equal(statSync(h.paths.journal).mode & 0o777, 0o600);
  assert.equal(statSync(h.paths.marker).mode & 0o777, 0o600);
  const inode = statSync(h.paths.journal).ino;
  assert.equal((await h.journal.open()).revision, 0);
  assert.equal(statSync(h.paths.journal).ino, inode, 'the journal is created once');
  assert.equal((await h.journal.read()).revision, 0);
  assert.deepEqual(readdirSync(h.dir).sort(), ['ks.json', 'ks.json.purchase-initialized', 'ks.json.purchases.json']);
  const missing = createPurchaseJournal({keystorePath: join(h.dir, 'absent.json')});
  await assert.rejects(missing.open(), e => e.message === 'purchase_journal_unreadable' && e.cause?.code === 'ENOENT');
  assert.ok(!existsSync(join(h.dir, 'absent.json.purchases.json')));
});

test('missing after initialization is a reconciliation refusal, not a fresh start', async t => {
  const h = setup(t);
  await h.journal.open(); rmSync(h.paths.journal);
  await assert.rejects(h.journal.open(), /^Error: purchase_journal_missing_reconciliation_required$/);
  await assert.rejects(h.journal.read(), /^Error: purchase_journal_missing_reconciliation_required$/);
  await assert.rejects(h.journal.update(() => {}), /^Error: purchase_journal_missing_reconciliation_required$/);
  assert.ok(!existsSync(h.paths.journal));
  writeFileSync(h.paths.journal, JSON.stringify(EMPTY)); rmSync(h.paths.marker);
  await assert.rejects(h.another().open(), /^Error: purchase_journal_unreadable$/, 'a journal without its marker is not adopted');
  assert.ok(!existsSync(h.paths.marker));
});

test('compare-and-set: a moved on-disk revision refuses the update; writes bump the revision durably', async t => {
  const fault = faultyFs(), h = setup(t, fault.fs);
  await h.journal.open(); const id = newId();
  const before = fault.fsyncs.length;
  const r1 = await h.journal.update(x => { x.entries[id] = entry(); x.active = id; });
  assert.equal(r1.revision, 1);
  assert.equal(h.onDisk().revision, 1);
  const synced = fault.fsyncs.slice(before);
  assert.equal(synced.length, 2); assert.match(synced[0], /\.purchases\.json\.\d+\.[0-9a-f]{12}\.tmp$/); assert.equal(synced[1], h.paths.directory);
  const other = h.another(); await other.read();
  await other.update(x => { x.entries[id].payment = 'issued'; });
  await assert.rejects(h.journal.update(x => { x.entries[id].payment = 'failed'; }), /^Error: purchase_journal_conflict$/);
  assert.equal(h.onDisk().entries[id].payment, 'issued', 'the conflicting write was not applied');
  assert.equal((await h.journal.read()).revision, 2);
  await assert.rejects(h.journal.update(x => { x.entries[id].payment = 'done'; }), /^Error: purchase_journal_active_holder_invalid$/, 'an update cannot settle an issued payment');
  assert.equal(h.onDisk().revision, 2);
  assert.equal((await h.journal.update(x => { x.store = STORE; })).revision, 3);
  await assert.rejects(h.another().update(() => {}), /^Error: purchase_journal_conflict$/, 'a handle that never read has no revision to compare');
});

test('durableWrite replaces a file with the given bytes at mode 0600 and leaves no temp file', async t => {
  const h = setup(t), target = join(h.dir, 'record.json');
  writeFileSync(target, 'old');
  assert.equal(await durableWrite(target, '{"kept":true}'), undefined);
  assert.equal(readFileSync(target, 'utf8'), '{"kept":true}');
  assert.equal(statSync(target).mode & 0o777, 0o600);
  assert.deepEqual(temps(h.dir), []);
});

test('an update that produces an invalid shape or returns a value is refused and never written', async t => {
  const h = setup(t); await h.journal.open();
  await assert.rejects(h.journal.update(x => { x.active = 'not-an-id'; }), /^Error: purchase_journal_write_refused$/);
  await assert.rejects(h.journal.update(x => { x.entries[newId()] = {...entry(), agreementAnchor: 'x'}; }), /^Error: purchase_journal_write_refused$/);
  await assert.rejects(h.journal.update(x => { x.entries[newId()] = withWrite('payment', 'sent'); }), /^Error: purchase_journal_write_refused$/);
  await assert.rejects(h.journal.update(() => ({})), /^Error: purchase_journal_write_refused$/);
  await assert.rejects(h.journal.update(x => { x.entries[newId()] = 'x'; throw Error('mutator failed'); }), /mutator failed/);
  assert.deepEqual(h.onDisk(), EMPTY);
});

for (const [name, content] of [['truncated JSON', '{"version":3,"revision":0,"active":null,"entries":{'], ['wrong version', '{"version":4,"revision":0,"active":null,"entries":{}}'],
  ['string version', '{"version":"3","revision":0,"active":null,"entries":{}}'], ['prototype shape without revision', '{"version":3,"active":null,"entries":{}}'],
  ['missing active', '{"version":3,"revision":0,"entries":{}}'], ['active false', '{"version":3,"revision":0,"active":false,"entries":{}}'],
  ['negative revision', '{"version":3,"revision":-1,"active":null,"entries":{}}'],
  ['array entries', '{"version":3,"revision":0,"active":null,"entries":[]}'], ['array store', '{"version":3,"revision":0,"active":null,"entries":{},"store":[]}']])
  test(`corrupt journal (${name}) blocks reads and writes on every handle`, async t => {
    const h = setup(t); await h.journal.open(); writeFileSync(h.paths.journal, content);
    const second = h.another();
    await assert.rejects(h.journal.read(), /^Error: purchase_journal_unreadable$/);
    await assert.rejects(h.journal.update(x => { x.active = null; }), /^Error: purchase_journal_unreadable$/);
    await assert.rejects(second.update(() => {}), /^Error: purchase_journal_unreadable$/);
    await assert.rejects(second.open(), /^Error: purchase_journal_unreadable$/);
    assert.equal(readFileSync(h.paths.journal, 'utf8'), content, 'a corrupt journal is never rewritten');
  });

test('validateJournal accepts an entry of only payment and agreementAnchor, pins their states and returns the document it accepts', () => {
  assert.equal(validateJournal(EMPTY), EMPTY);
  const id = newId();
  for (const state of ['approved', 'done', 'failed']) assert.ok(validateJournal({...EMPTY, entries: {[id]: withWrite('agreementAnchor', state)}}));
  assert.ok(validateJournal({...EMPTY, active: id, entries: {[id]: {payment: 'issued', agreementAnchor: 'approved'}}}), 'the interim holder entry is accepted');
  assert.ok(validateJournal({...EMPTY, active: id, entries: {[id]: withWrite('payment', 'issued')}}));
  assert.throws(() => validateJournal({...EMPTY, entries: {[id]: withWrite('payment', 'unknown')}}), /^Error: purchase_journal_unreadable$/, 'a state outside the vocabulary is refused');
  for (const key of ['termsHash', 'reservation', 'state', 'writes', 'delegation'])
    assert.throws(() => validateJournal({...EMPTY, entries: {[id]: entry({[key]: 'x'})}}), /^Error: purchase_journal_field_unknown$/, `${key} is not part of the interim entry`);
  assert.throws(() => validateJournal({...EMPTY, entries: {[id]: {payment: 'approved'}}}), /^Error: purchase_journal_unreadable$/);
  assert.throws(() => validateJournal({...EMPTY, active: newId()}), /^Error: purchase_journal_unreadable$/, 'active must name an entry');
  assert.throws(() => validateJournal({...EMPTY, entries: {'../x': entry()}}), /^Error: purchase_journal_unreadable$/);
  const many = count => Object.fromEntries(Array.from({length: count}, () => [newId(), entry()]));
  assert.ok(validateJournal({...EMPTY, entries: many(10_000)}), 'the journal holds up to 10,000 entries');
  assert.throws(() => validateJournal({...EMPTY, entries: many(10_001)}), /^Error: purchase_journal_unreadable$/, 'one entry more is refused');
});

test('a journal file opens with exactly 10,000 records of a kind; one more is refused on open and the file stays as it is', async t => {
  const move = {stage: 'anchor', key: '', moveId: '', state: 'done'};
  for (const [name, holding] of Object.entries({
    entries: count => ({...EMPTY, entries: Object.fromEntries(Array.from({length: count}, () => [newId(), entry()]))}),
    moves: count => ({...EMPTY, moves: Array(count).fill(move)}),
  })) {
    const h = setup(t);
    await h.journal.open();
    const full = JSON.stringify(holding(10_000)), over = JSON.stringify(holding(10_001));
    assert.ok(over.length < PURCHASE_JOURNAL_MAX_BYTES, 'the size limit does not refuse it');
    writeFileSync(h.paths.journal, full);
    assert.equal(Object.keys((await h.another().open())[name]).length, 10_000);
    writeFileSync(h.paths.journal, over);
    await assert.rejects(h.another().open(), /^Error: purchase_journal_unreadable$/, name);
    assert.ok(readFileSync(h.paths.journal, 'utf8') === over, name);
  }
});

test('withLock: O_EXCL, released after the callback, never stolen on age; in-process callers queue', async t => {
  const h = setup(t); await h.journal.open();
  const order = []; let finish; const gate = new Promise(resolve => { finish = resolve; });
  const first = h.journal.withLock(async () => { order.push('a1'); assert.ok(existsSync(h.paths.lock)); await gate; order.push('a2'); return 'first'; });
  const second = h.another().withLock(async () => { order.push('b'); return 'second'; });
  await new Promise(setImmediate);
  assert.deepEqual(order, ['a1']);
  finish();
  assert.deepEqual(await Promise.all([first, second]), ['first', 'second']);
  assert.deepEqual(order, ['a1', 'a2', 'b']);
  assert.ok(!existsSync(h.paths.lock));
  writeFileSync(h.paths.lock, '{"pid":1}'); utimesSync(h.paths.lock, 1, 1);
  const bytes = readFileSync(h.paths.journal, 'utf8');
  await assert.rejects(h.journal.withLock(async () => { throw Error('must not run'); }), e => e.message === 'journal_locked' && e.cause?.code === 'EEXIST');
  await assert.rejects(h.journal.update(() => {}), /^Error: journal_locked$/);
  await assert.rejects(h.another().open(), /^Error: journal_locked$/);
  assert.ok(existsSync(h.paths.lock), 'an old lock is left for reconciliation');
  assert.equal(readFileSync(h.paths.journal, 'utf8'), bytes);
});

test('a keystore with a second hard link, or with a count that cannot be read, takes no lock and changes nothing', async t => {
  const h = setup(t), second = join(h.dir, 'second.json'), linked = {code: 'keystore_hard_linked'};
  await h.journal.open();
  const refusesAll = async (journal, what) => {
    const before = readdirSync(h.dir).sort(), bytes = readFileSync(h.paths.journal, 'utf8');
    for (const run of [() => journal.open(), () => journal.update(assert.fail), () => journal.withLock(assert.fail)]) await assert.rejects(run(), linked, what);
    assert.deepEqual([readdirSync(h.dir).sort(), readFileSync(h.paths.journal, 'utf8')], [before, bytes], what);
  };
  fs.linkSync(h.keystorePath, second);
  await refusesAll(h.journal, 'the first name');
  await refusesAll(createPurchaseJournal({keystorePath: second}), 'the second name');
  assert.equal((await h.journal.read()).revision, 0, 'a read takes no lock');
  rmSync(second);
  assert.equal(await h.journal.withLock(() => 'done'), 'done', 'one name takes the lock');

  const counted = change => h.another({...fs, statSync: (path, ...rest) => path === realpathSync(h.keystorePath) ? change() : fs.statSync(path, ...rest)});
  for (const [what, change] of [['a failed read', () => { throw Object.assign(new Error('injected EIO'), {code: 'EIO'}); }], ['no count', () => ({})], ['zero', () => ({nlink: 0})], ['a text', () => ({nlink: '1'})]])
    await refusesAll(counted(change), what);
});

test('a lock file that took the place of this one is left alone and refuses the next caller', async t => {
  const h = setup(t); await h.journal.open();
  const other = '{"pid":1}';
  assert.equal(await h.journal.withLock(() => { rmSync(h.paths.lock); writeFileSync(h.paths.lock, other); return 'done'; }), 'done');
  assert.equal(readFileSync(h.paths.lock, 'utf8'), other);
  await assert.rejects(h.journal.withLock(assert.fail), {code: 'journal_locked'});
});

test('a lock file with the same inode on another device is left alone and refuses the next caller', async t => {
  const h = setup(t); await h.journal.open();
  let checked = 0;
  const swapped = h.another({
    ...fs,
    lstatSync(path, ...rest) {
      const stat = fs.lstatSync(path, ...rest);
      if (path !== h.paths.lock) return stat;
      checked++;
      return {ino: stat.ino, dev: stat.dev + 1n};
    },
  });
  assert.equal(await swapped.withLock(() => 'done'), 'done');
  assert.equal(checked, 1);
  assert.ok(existsSync(h.paths.lock));
  await assert.rejects(h.journal.withLock(assert.fail), {code: 'journal_locked'});
});

test('two lock files whose file numbers are equal as plain numbers are told apart', async t => {
  const h = setup(t), mine = 2n ** 53n + 1n; await h.journal.open();
  let named = mine;
  const numbered = (stat, ino) => Object.assign(stat, {ino: typeof stat.ino === 'bigint' ? ino : Number(ino)});
  const journal = h.another({...fs, fstatSync: (...args) => numbered(fs.fstatSync(...args), mine),
    lstatSync: (path, ...rest) => path === h.paths.lock ? numbered(fs.lstatSync(path, ...rest), named) : fs.lstatSync(path, ...rest)});
  await journal.withLock(owner => {
    assert.deepEqual([journal.isLockLost(), journal.isLive(owner)], [false, true]);
    named = 2n ** 53n;
    assert.deepEqual([journal.isLockLost(), journal.isLive(owner)], [true, false]);
  });
  assert.ok(existsSync(h.paths.lock), 'the other file is left alone');
});

test('while the keystore has a second name the lock counts as lost, and what is known can still be saved', async t => {
  const h = setup(t), second = join(h.dir, 'second.json'); await h.journal.open();
  await h.journal.withLock(async owner => {
    assert.equal(h.journal.isLockLost(), false);
    fs.linkSync(h.keystorePath, second);
    assert.deepEqual([h.journal.isLockLost(), h.journal.isLive(owner)], [true, true]);
    await h.journal.updateUnderOwner(owner, () => {});
    rmSync(second);
    assert.deepEqual([h.journal.isLockLost(), h.journal.isLive(owner)], [false, true]);
  });
  assert.equal(h.onDisk().revision, 1);
});

test('a lock file whose identity cannot be checked is left alone and refuses the next caller', async t => {
  for (const method of ['fstatSync', 'lstatSync']) {
    const h = setup(t); await h.journal.open();
    let checked = 0;
    const unclear = h.another({
      ...fs,
      [method](...args) {
        if (method === 'fstatSync' || args[0] === h.paths.lock) {
          checked++;
          throw Object.assign(new Error('injected EIO'), {code: 'EIO'});
        }
        return fs[method](...args);
      },
    });
    assert.equal(await unclear.withLock(() => 'done'), 'done', method);
    assert.equal(checked, 1, method);
    assert.ok(existsSync(h.paths.lock), method);
    await assert.rejects(h.journal.withLock(assert.fail), {code: 'journal_locked'}, method);
  }
});

test('an injected failure at a partial write, at the file fsync and at the rename, each followed by a valid update in the same process: the prior record is kept, the retry commits once at the next revision, and no file is removed by hand', async t => {
  for (const kind of ['write', 'fsync', 'rename']) {
    const fault = faultyFs(), h = setup(t, fault.fs), id = newId();
    await h.journal.open();
    await h.journal.update(x => { x.entries[id] = entry(); });
    fault.arm(kind, /\.tmp$/);
    await assert.rejects(h.journal.update(x => { x.entries[id].payment = 'done'; }), e => e.code === 'EIO' && e.message === 'injected EIO', kind);
    assert.equal(h.onDisk().revision, 1, kind);
    assert.equal(h.onDisk().entries[id].payment, 'approved', kind);
    assert.deepEqual(temps(h.dir), [], kind);
    const retry = await h.journal.update(x => { x.entries[id].payment = 'done'; });
    assert.equal(retry.revision, 2, kind);
    assert.deepEqual(h.onDisk(), retry, kind);
    assert.deepEqual(temps(h.dir), [], kind);
  }
});

test('a failed directory fsync after the rename reports purchase_journal_commit_uncertain; the next read reconciles to the revision on disk, a retry with the old expected revision refuses by CAS, and nothing newer is overwritten', async t => {
  const fault = faultyFs(), h = setup(t, fault.fs), id = newId();
  await h.journal.open();
  await h.journal.update(x => { x.entries[id] = entry(); });
  const stale = h.another(); await stale.read();
  fault.arm('fsync', h.paths.directory);
  await assert.rejects(h.journal.update(x => { x.entries[id].payment = 'done'; }),
    e => e.code === 'purchase_journal_commit_uncertain' && e.message === 'purchase_journal_commit_uncertain' && e.cause?.code === 'EIO');
  assert.equal(h.onDisk().revision, 2);
  await assert.rejects(h.journal.update(x => { x.entries[id].payment = 'failed'; }), /^Error: purchase_journal_commit_uncertain$/);
  await assert.rejects(stale.update(x => { x.entries[id].payment = 'failed'; }), /^Error: purchase_journal_conflict$/);
  fault.arm('fsync', h.paths.journal);
  await assert.rejects(h.journal.read(), e => e.message === 'purchase_journal_commit_uncertain' && e.cause?.code === 'EIO', 'a failed reconciliation stays uncertain');
  await assert.rejects(h.journal.update(() => {}), /^Error: purchase_journal_commit_uncertain$/);
  const before = fault.fsyncs.length;
  const seen = await h.journal.read();
  assert.deepEqual(fault.fsyncs.slice(before), [h.paths.journal, h.paths.directory]);
  assert.equal(seen.revision, 2);
  assert.equal(seen.entries[id].payment, 'done');
  const next = await h.journal.update(x => { assert.equal(x.entries[id].payment, 'done'); x.entries[id].payment = 'failed'; });
  assert.equal(next.revision, 3);
  assert.equal(h.onDisk().entries[id].payment, 'failed');
});

/** A handle whose update from revision 1 (`previous`) to 2 (`committed`) was renamed into place, but whose directory fsync failed. */
async function setupUncertain(t) {
  const fault = faultyFs(), h = setup(t, fault.fs), id = newId();
  await h.journal.open();
  await h.journal.update(x => { x.entries[id] = entry(); });
  const previous = readFileSync(h.paths.journal, 'utf8');
  fault.arm('fsync', h.paths.directory);
  await assert.rejects(h.journal.update(x => { x.entries[id].payment = 'done'; }), /^Error: purchase_journal_commit_uncertain$/);
  return {...h, fault, id, previous, committed: readFileSync(h.paths.journal, 'utf8')};
}

const changed = (json, change) => { const document = JSON.parse(json); change(document); return JSON.stringify(document); };
for (const method of ['read', 'open'])
  for (const [problem, damage, code, causeCode] of [
    ['a failed file read', h => h.fault.arm('read', h.paths.journal), 'purchase_journal_unreadable', 'EIO'],
    ['truncated JSON', h => writeFileSync(h.paths.journal, h.committed.slice(0, 20)), 'purchase_journal_unreadable'],
    ['a key outside the schema', h => writeFileSync(h.paths.journal, changed(h.committed, x => { x.note = 'x'; })), 'purchase_journal_field_unknown'],
    ['an issued outcome without its active holder', h => writeFileSync(h.paths.journal, changed(h.committed, x => { x.entries[h.id].payment = 'issued'; })), 'purchase_journal_active_holder_invalid'],
    ['no init marker', h => rmSync(h.paths.marker), 'purchase_journal_unreadable'],
  ])
    test(`after an uncertain commit, ${method}() meeting ${problem} leaves the handle uncertain: update refuses until a later ${method}() fsyncs again and returns the revision on disk`, async t => {
      const h = await setupUncertain(t);
      damage(h);
      await assert.rejects(h.journal[method](), e => e.code === code && (causeCode === undefined || e.cause?.code === causeCode));
      writeFileSync(h.paths.journal, h.committed); writeFileSync(h.paths.marker, '');
      await assert.rejects(h.journal.update(() => assert.fail('a refused update must not run its mutator')), /^Error: purchase_journal_commit_uncertain$/);
      const before = h.fault.fsyncs.length;
      assert.equal((await h.journal[method]()).revision, 2);
      assert.deepEqual(h.fault.fsyncs.slice(before), [h.paths.journal, h.paths.directory]);
      assert.equal((await h.journal.update(x => { x.entries[h.id].payment = 'failed'; })).revision, 3);
    });

test('an uncertain handle that read an invalid journal does not update a previous revision put back in its place until it has read it', async t => {
  const h = await setupUncertain(t);
  writeFileSync(h.paths.journal, h.committed.slice(0, 20));
  await assert.rejects(h.journal.read(), /^Error: purchase_journal_unreadable$/);
  writeFileSync(h.paths.journal, h.previous);
  await assert.rejects(h.journal.update(x => { x.entries[h.id].payment = 'failed'; }), /^Error: purchase_journal_commit_uncertain$/);
  assert.equal(readFileSync(h.paths.journal, 'utf8'), h.previous, 'the refused update writes nothing');
  assert.equal((await h.journal.read()).revision, 1);
  assert.equal((await h.journal.update(x => { x.entries[h.id].payment = 'failed'; })).revision, 2);
});

test('a failed first write in open() leaves no init marker and the next open creates the journal; a temp file left by a crashed writer with the same pid does not block a write', async t => {
  const fault = faultyFs(), h = setup(t, fault.fs);
  fault.arm('fsync', /\.tmp$/);
  await assert.rejects(h.journal.open(), e => e.code === 'EIO');
  assert.ok(!existsSync(h.paths.marker));
  assert.ok(!existsSync(h.paths.journal));
  assert.deepEqual(temps(h.dir), []);
  assert.deepEqual(await h.journal.open(), EMPTY);
  assert.ok(existsSync(h.paths.marker));
  const leftover = `${h.paths.journal}.${process.pid}.tmp`;
  writeFileSync(leftover, '{"version":3,"revision":99');
  const id = newId();
  assert.equal((await h.journal.update(x => { x.entries[id] = entry(); })).revision, 1);
  assert.equal(h.onDisk().revision, 1);
  assert.equal(readFileSync(leftover, 'utf8'), '{"version":3,"revision":99', 'a leftover temp file is never read or replaced');
  const late = faultyFs(), fresh = setup(t, late.fs);
  late.arm('fsync', fresh.paths.directory, 1);
  await assert.rejects(fresh.journal.open(), e => e.code === 'purchase_journal_commit_uncertain');
  assert.ok(existsSync(fresh.paths.marker), 'a committed first write keeps its marker');
  assert.deepEqual(await fresh.journal.open(), EMPTY);
});

test('update called inside another update\'s callback, or from a second handle, cannot interleave: a nested call refuses journal_update_not_locked; a call from a second handle queues or refuses; and neither write is lost', async t => {
  const h = setup(t); await h.journal.open();
  const [a, b, c] = [newId(), newId(), newId()];
  const nested = [];
  await h.journal.update(async x => {
    nested.push(await h.journal.update(() => {}).catch(e => e), await h.another().update(() => {}).catch(e => e));
    x.entries[a] = entry();
  });
  nested.push(await h.journal.withLock(() => h.journal.update(() => {}).catch(e => e)));
  assert.deepEqual(nested.map(e => e.message), ['journal_update_not_locked', 'journal_update_not_locked', 'journal_update_not_locked']);
  assert.equal(h.onDisk().revision, 1);
  const second = h.another(); await second.read();
  const order = []; let finish; const gate = new Promise(resolve => { finish = resolve; });
  const first = h.journal.update(async x => { order.push('first'); await gate; x.entries[b] = entry(); });
  const queued = second.update(x => { order.push('second'); x.entries[c] = entry(); });
  await new Promise(setImmediate);
  finish();
  assert.equal((await first).revision, 2);
  await assert.rejects(queued, /^Error: purchase_journal_conflict$/);
  assert.deepEqual(order, ['first'], 'the queued update waited and then refused before its mutator ran');
  await second.read();
  assert.equal((await second.update(x => { x.entries[c] = entry(); })).revision, 3);
  assert.deepEqual(Object.keys(h.onDisk().entries).sort(), [a, b, c].sort());
});

test('a second handle that has read the journal cannot update it inside the first handle\'s update or withLock: its mutator never runs, no record is lost, and the same update commits once the lock is free', async t => {
  const h = setup(t), second = h.another(); await h.journal.open(); await second.read();
  const [outer, inner] = [newId(), newId()];
  let mutatorRuns = 0;
  const issuePayment = x => { mutatorRuns++; x.entries[inner] = withWrite('payment', 'issued'); x.active = inner; };
  const attempt = () => second.update(issuePayment).then(() => 'committed', e => e.message);
  let insideUpdate;
  const saved = await h.journal.update(async x => { insideUpdate = await attempt(); x.entries[outer] = entry(); });
  assert.deepEqual([insideUpdate, await h.journal.withLock(attempt)], ['journal_update_not_locked', 'journal_update_not_locked']);
  assert.equal(mutatorRuns, 0);
  assert.deepEqual(h.onDisk(), {...EMPTY, revision: 1, entries: {[outer]: entry()}});
  assert.deepEqual(saved, h.onDisk());
  await second.read();
  assert.equal(await attempt(), 'committed');
  assert.deepEqual(h.onDisk(), {...EMPTY, revision: 2, active: inner, entries: {[outer]: entry(), [inner]: withWrite('payment', 'issued')}});
});

test('work that outlives its withLock callback no longer holds the lock: its later update and withLock each take the lock themselves', async t => {
  const h = setup(t); await h.journal.open();
  const id = newId(); let proceed; const gate = new Promise(resolve => { proceed = resolve; });
  let late;
  await h.journal.withLock(() => {
    late = gate.then(async () => {
      const lockSeen = [];
      const saved = await h.journal.update(x => { lockSeen.push(existsSync(h.paths.lock)); x.entries[id] = entry(); });
      await h.journal.withLock(() => { lockSeen.push(existsSync(h.paths.lock)); });
      return {revision: saved.revision, lockSeen};
    });
  });
  assert.ok(!existsSync(h.paths.lock), 'the lock is released while that work is still waiting');
  proceed();
  assert.deepEqual(await late, {revision: 1, lockSeen: [true, true]});
  assert.deepEqual(h.onDisk().entries, {[id]: entry()});
  assert.ok(!existsSync(h.paths.lock));
});

test('withLock called inside a held lock refuses at once, awaited or not and from either handle: its callback never runs and the outer call finishes', async t => {
  const h = setup(t), second = h.another(); await h.journal.open();
  let nestedRuns = 0;
  const nest = journal => journal.withLock(() => { nestedRuns++; }).then(() => 'ran', e => e.message);
  const refused = 'journal_update_not_locked';
  assert.deepEqual(await h.journal.withLock(async () => [await nest(h.journal), await nest(second)]), [refused, refused]);
  let insideUpdate;
  assert.equal((await h.journal.update(async () => { insideUpdate = await nest(h.journal); })).revision, 1);
  assert.equal(insideUpdate, refused);
  let notAwaited;
  assert.equal(await h.journal.withLock(() => { notAwaited = nest(h.journal); return 'outer'; }), 'outer');
  assert.ok(!existsSync(h.paths.lock));
  assert.equal(await notAwaited, refused);
  assert.equal(nestedRuns, 0);
  assert.equal(await nest(h.journal), 'ran', 'the same call runs once the lock is free');
});

test('open() called inside a held lock finishes under that lock instead of waiting for it', async t => {
  const h = setup(t);
  const opened = await h.journal.withLock(async () => [await h.journal.open(), await h.another().open(), existsSync(h.paths.lock)]);
  assert.deepEqual(opened, [EMPTY, EMPTY, true]);
  assert.ok(!existsSync(h.paths.lock));
});

const SECRET_NAMES = ['signingKey', 'privateKey', 'secretKey', 'seed', 'mnemonic', 'token', 'apiKey', 'password'];
test('table: journal and wallet-entry writes refuse each of signingKey, privateKey, secretKey, seed, mnemonic, token, apiKey and password, in any case and nested, and any key outside the record schema; nothing is written', async t => {
  const h = setup(t), id = newId();
  await h.journal.open();
  await h.journal.update(x => { x.entries[id] = entry(); x.store = STORE; });
  const bytes = readFileSync(h.paths.journal, 'utf8');
  const places = [
    [x => x, ''],
    [x => x.entries[id], `entries.${id}.`],
    [x => x.store, 'store.'],
  ];
  for (const name of [...SECRET_NAMES, 'note']) for (const spelling of new Set([name, name.toLowerCase(), name.toUpperCase()])) {
    for (const [place, prefix] of places) {
      await assert.rejects(h.journal.update(x => { place(x)[spelling] = 'fixture-value'; }),
        e => e.message === 'purchase_journal_field_unknown' && e.path === `${prefix}${spelling}` && !JSON.stringify({...e, message: e.message}).includes('fixture-value'), `${prefix}${spelling}`);
    }
  }
  assert.equal(readFileSync(h.paths.journal, 'utf8'), bytes);
  assert.ok(!SECRET_NAMES.some(name => JSON.stringify(JOURNAL_RECORD_SCHEMA).toLowerCase().includes(`"${name.toLowerCase()}"`)), 'no schema field collides with a secret name');
});

test('table over journal documents: an entry with payment issued, or with agreementAnchor issued, while active is null, while another entry is active, or with two entries active, each refuses validateJournal and nothing is written; exactly one active holder that is that entry passes as the control; an update that clears or moves active, or relabels or removes that entry, while that outcome is unreconciled refuses', async t => {
  for (const key of ['payment', 'agreementAnchor']) {
    const [holder, idle] = [newId(), newId()];
    const issued = () => withWrite(key, 'issued');
    for (const [label, document] of [
      ['active is null', {...EMPTY, entries: {[holder]: issued()}}],
      ['another entry is active', {...EMPTY, active: idle, entries: {[holder]: issued(), [idle]: entry()}}],
      ['two entries hold', {...EMPTY, active: holder, entries: {[holder]: issued(), [idle]: issued()}}],
    ]) assert.throws(() => validateJournal(document), /^Error: purchase_journal_active_holder_invalid$/, `${key}: ${label}`);
    const control = {...EMPTY, active: holder, entries: {[holder]: issued(), [idle]: entry()}};
    assert.equal(validateJournal(control), control, `${key}: control`);

    const h = setup(t); await h.journal.open();
    await assert.rejects(h.journal.update(x => { x.entries[holder] = issued(); }), /^Error: purchase_journal_active_holder_invalid$/);
    assert.deepEqual(h.onDisk(), EMPTY, `${key}: nothing is written`);
    await h.journal.update(x => { x.entries = structuredClone(control.entries); x.active = holder; });
    const bytes = readFileSync(h.paths.journal, 'utf8');
    await assert.rejects(h.journal.update(x => { x.active = null; }), /^Error: purchase_journal_active_holder_invalid$/);
    await assert.rejects(h.journal.update(x => { x.active = idle; }), /^Error: purchase_journal_active_holder_invalid$/);
    await assert.rejects(h.journal.update(x => { delete x.entries[holder]; x.active = null; }), /^Error: purchase_journal_active_holder_invalid$/, `${key}: removing the holder is not a reconciliation`);
    await assert.rejects(h.journal.update(x => { x.entries[holder][key] = 'done'; x.active = null; }), /^Error: purchase_journal_active_holder_invalid$/, `${key}: relabelling the outcome is not a reconciliation`);
    assert.equal(readFileSync(h.paths.journal, 'utf8'), bytes, `${key}: refused updates write nothing`);
  }
});

test('an update cannot change an entry whose payment or agreement anchor is issued: relabelling, rewriting, removing or replacing it, or clearing or moving active, refuses purchase_journal_active_holder_invalid with the bytes unchanged, before and after a reopen', async t => {
  for (const [key, other] of [['payment', 'agreementAnchor'], ['agreementAnchor', 'payment']]) {
    const h = setup(t), reopened = h.another(), [held, idle] = [newId(), newId()];
    await h.journal.open();
    await h.journal.update(x => { x.entries = {[held]: withWrite(key, 'issued'), [idle]: entry()}; x.active = held; });
    await reopened.open();
    const bytes = readFileSync(h.paths.journal, 'utf8');
    const relabels = ['approved', 'done', 'failed'].flatMap(state => [
      [`${key} set to ${state}`, x => { x.entries[held][key] = state; }],
      [`${key} set to ${state} and active cleared`, x => { x.entries[held][key] = state; x.active = null; }],
    ]);
    for (const [label, change] of [...relabels,
      [`${other} rewritten`, x => { x.entries[held][other] = 'done'; }],
      ['the entry removed', x => { delete x.entries[held]; }],
      ['the entry removed and active cleared', x => { delete x.entries[held]; x.active = null; }],
      ['the entry moved to another id', x => { x.entries[idle] = x.entries[held]; delete x.entries[held]; x.active = idle; }],
      ['active cleared', x => { x.active = null; }],
      ['active moved', x => { x.active = idle; }],
      ['a second purchase issued', x => { x.entries[idle].payment = 'issued'; }],
      ['the outcome settled while a second purchase is issued', x => { x.entries[held][key] = 'done'; x.entries[idle].payment = 'issued'; x.active = idle; }],
    ])
      for (const [handle, journal] of [['same handle', h.journal], ['reopened handle', reopened]]) {
        await assert.rejects(journal.update(change), /^Error: purchase_journal_active_holder_invalid$/, `${key}, ${handle}: ${label}`);
        assert.equal(readFileSync(h.paths.journal, 'utf8'), bytes, `${key}, ${handle}: ${label}`);
      }
    const saved = await reopened.update(x => { x.entries[held] = withWrite(key, 'issued'); x.entries[idle].payment = 'failed'; });
    assert.deepEqual(saved, {...EMPTY, revision: 2, active: held, entries: {[held]: withWrite(key, 'issued'), [idle]: withWrite('payment', 'failed')}}, `${key}: writing the same entry again beside another change commits`);
  }
});

test('a purchase is approved, issued, saved and reopened, and the first commit after the reopen lands: each update raises the revision once and the issued entry stays active', async t => {
  const h = setup(t), [id, later] = [newId(), newId()];
  assert.equal((await h.journal.open()).revision, 0);
  assert.equal((await h.journal.update(x => { x.entries[id] = entry(); x.active = id; })).revision, 1);
  assert.equal((await h.journal.update(x => { x.entries[id].payment = 'issued'; })).revision, 2);
  // The store takes one revision for its identity. A saved purchase takes none.
  const first = await openStore(h.journal, h.keystorePath);
  assert.equal(await first.savedPurchases.savePurchase(id, {status: 'paying'}), 1);
  first.close();
  const reopened = h.another(), issued = {...EMPTY, active: id, store: {identity: first.identity}, entries: {[id]: withWrite('payment', 'issued')}};
  assert.deepEqual(await reopened.open(), {...issued, revision: 3});
  assert.equal((await reopened.update(x => { x.entries[later] = entry(); })).revision, 4);
  const second = await openStore(reopened, h.keystorePath);
  t.after(() => second.close());
  assert.deepEqual(await second.savedPurchases.getPurchase(id), {status: 'paying'});
  assert.equal(await second.savedPurchases.savePurchase(id, {status: 'outcome pending'}), 2);
  assert.deepEqual(await second.savedPurchases.listPurchases(), [{purchaseId: id, record: {status: 'outcome pending'}}]);
  assert.deepEqual(h.onDisk(), {...issued, revision: 4, entries: {...issued.entries, [later]: entry()}});
});

test('update refuses a mutator that leaves a revision other than the one it read, valid or not, with the bytes unchanged', async t => {
  const h = setup(t), id = newId(); await h.journal.open();
  await h.journal.update(x => { x.entries[id] = entry(); });
  const bytes = readFileSync(h.paths.journal, 'utf8');
  for (const revision of [-1, 1.5, NaN, '1', null, undefined, 0, 2, 7]) {
    await assert.rejects(h.journal.update(x => { x.revision = revision; }), /^Error: purchase_journal_write_refused$/, `revision ${revision}`);
    assert.equal(readFileSync(h.paths.journal, 'utf8'), bytes, `revision ${revision}`);
  }
  await assert.rejects(h.journal.update(x => { delete x.revision; }), /^Error: purchase_journal_write_refused$/);
  assert.equal(readFileSync(h.paths.journal, 'utf8'), bytes);
  assert.equal((await h.journal.update(x => { x.entries[id].payment = 'failed'; })).revision, 2);
});

test('a journal at the highest revision refuses an update instead of writing a revision it could not read back', async t => {
  const h = setup(t); await h.journal.open();
  const bytes = JSON.stringify({...EMPTY, revision: Number.MAX_SAFE_INTEGER});
  writeFileSync(h.paths.journal, bytes);
  assert.equal((await h.journal.read()).revision, Number.MAX_SAFE_INTEGER);
  await assert.rejects(h.journal.update(() => {}), /^Error: purchase_journal_write_refused$/);
  assert.equal(readFileSync(h.paths.journal, 'utf8'), bytes);
});

test('a key outside the schema is refused with its path at any depth, inside a field value, in a list and behind another fault, by validateJournal, update and read, with the bytes unchanged', async t => {
  const h = setup(t), [id, other] = [newId(), newId()]; await h.journal.open();
  await h.journal.update(x => { x.entries = {[id]: entry(), [other]: entry()}; x.store = STORE; });
  const bytes = readFileSync(h.paths.journal, 'utf8'), keyed = () => ({signingKey: 'fixture-value'});
  for (const [path, change] of [
    ['version.signingKey', x => { x.version = keyed(); }],
    ['revision.signingKey', x => { x.revision = keyed(); }],
    ['active.signingKey', x => { x.active = keyed(); }],
    [`entries.${id}.payment.signingKey`, x => { x.entries[id].payment = keyed(); }],
    [`entries.${id}.agreementAnchor.signingKey`, x => { x.entries[id].agreementAnchor = keyed(); }],
    [`entries.${id}.payment.0`, x => { x.entries[id].payment = [keyed()]; }],
    ['store.identity.signingKey', x => { x.store.identity = keyed(); }],
    ['entries.0.signingKey', x => { x.entries = [keyed()]; }],
    [`entries.${other}.signingKey`, x => { x.active = 7; x.entries[id] = {payment: 'sent'}; x.entries[other].signingKey = 'fixture-value'; }],
  ]) {
    const refused = e => e.message === 'purchase_journal_field_unknown' && e.path === path && !inspect(e).includes('fixture-value');
    const document = JSON.parse(bytes); change(document);
    assert.throws(() => validateJournal(document), refused, path);
    await assert.rejects(h.journal.update(change), refused, path);
    assert.equal(readFileSync(h.paths.journal, 'utf8'), bytes, path);
    writeFileSync(h.paths.journal, JSON.stringify(document));
    await assert.rejects(h.journal.read(), refused, path);
    writeFileSync(h.paths.journal, bytes);
  }
});

test('a journal of another version is unreadable, whatever keys its entries hold', () => {
  const id = newId();
  assert.throws(() => validateJournal({...EMPTY, version: 4, entries: {[id]: {termsHash: 'a'.repeat(64), writes: {payment: {state: 'issued'}}}}}), /^Error: purchase_journal_unreadable$/);
});

test('a journal that cannot be parsed leaves none of its text in the error, its cause or its printed form', async t => {
  const h = setup(t); await h.journal.open();
  // Characters that no temp directory name holds, repeated so that any quoted part of the text shows one.
  const saved = '§¶'.repeat(12);
  const silent = code => e => e.message === code && !/[§¶]/.test(inspect(e, {depth: 10, showHidden: true}));
  for (const content of [saved, `{"version":3,"note":${saved}}`, `{"version":3,"note":"${saved}`, `{"version":3}${saved}`]) {
    writeFileSync(h.paths.journal, content);
    for (const call of [() => h.journal.open(), () => h.journal.read(), () => h.journal.update(() => {}), () => h.another().open()])
      await assert.rejects(call(), silent('purchase_journal_unreadable'), content.slice(0, 20));
    assert.equal(readFileSync(h.paths.journal, 'utf8'), content);
  }
});

const walletFields = id => ({
  termsHash: 'a'.repeat(64), state: 'reserved', reservation: id, payee: '0x' + 'a'.repeat(64),
  amountOs: '9'.repeat(39), feeCeilingOs: '9'.repeat(39),
});
const holderError = {code: 'purchase_journal_active_holder_invalid'};
async function refusesWithoutChange(paths, operation, error) {
  const before = readFileSync(paths.journal);
  await assert.rejects(operation, error);
  assert.deepEqual(readFileSync(paths.journal), before);
}

test('a wallet entry keeps its exact fields across a reopen and refuses a wrong type, a missing field or an extra key', async t => {
  const {journal, paths, another} = setup(t);
  const id = newId(), fields = walletFields(id), full = entry(fields);
  assert.equal(Buffer.byteLength(JSON.stringify(full)), 373);
  await journal.open();
  const put = value => journal.update(doc => { doc.entries[id] = value; });
  await put(full);
  assert.deepEqual((await another().open()).entries[id], full);
  const invalid = {code: 'purchase_journal_write_refused'}, unknown = {code: 'purchase_journal_field_unknown'};
  const refuse = (value, error) => refusesWithoutChange(paths, () => put(value), error);
  for (const [key, value] of Object.entries(fields)) {
    const partial = {...full};
    delete partial[key];
    await refuse(partial, unknown);
    await refuse({...full, [key]: 1}, invalid);
    await refuse({...full, [key]: value + '0'}, invalid);
    await refuse({...full, [key]: {id}}, unknown);
  }
  for (const key of ['writes', 'delegation', 'note']) await refuse({...full, [key]: {}}, unknown);
  for (const bad of [{termsHash: 'A'.repeat(64)}, {payee: '0x' + 'A'.repeat(64)}, {reservation: 'x'.repeat(20)},
    {amountOs: '01'}, {feeCeilingOs: '-1'}]) await refuse({...full, ...bad}, invalid);
  for (const state of ['starting', 'started', 'paying', 'executed', 'failed']) await put({...full, state, amountOs: '0', feeCeilingOs: '0'});
});

test('saving a purchase record never changes the wallet entry, and a purchase record cannot hold a write state', async t => {
  const {journal, keystorePath, paths, another} = setup(t);
  const id = newId(), held = entry({...walletFields(id), payment: 'issued'});
  await journal.open();
  await journal.update(doc => { doc.entries[id] = held; doc.active = id; });
  const opened = await openStore(journal, keystorePath), store = opened.savedPurchases;
  t.after(() => opened.close());
  for (const status of ['agreement_anchored', 'wallet_outcome_unknown']) {
    await store.savePurchase(id, {status});
    const saved = await another().open();
    assert.deepEqual(saved.entries[id], held);
    assert.equal(saved.active, id);
    assert.deepEqual(await store.getPurchase(id), {status});
  }
  for (const record of [{payment: 'issued'}, {writes: {payment: 'issued'}}, {status: {payment: 'issued'}},
    {status: 'agreement_anchored', agreementAnchor: 'done'}])
    await refusesWithoutChange(paths, () => store.savePurchase(id, record), {code: 'purchase_record_refused'});
});

test('an issued payment or Agreement anchor keeps its purchase active after a reopen', async t => {
  for (const write of ['payment', 'agreementAnchor']) {
    const {journal, paths, another} = setup(t);
    const id = newId(), other = newId(), fields = walletFields(id);
    const held = entry({...fields, [write]: 'issued'});
    await journal.open();
    await journal.update(doc => { doc.entries = {[id]: held, [other]: entry()}; doc.active = id; });
    const reopened = another(), saved = await reopened.open();
    assert.deepEqual(saved.entries[id], held);
    const refuse = change => refusesWithoutChange(paths, () => reopened.update(change), holderError);
    for (const active of [null, other]) await refuse(doc => { doc.active = active; });
    await refuse(doc => { delete doc.entries[id]; doc.active = null; });
    await refuse(doc => { doc.entries[other][write] = 'issued'; });
    await refuse(doc => { doc.entries[id][write] = 'done'; });
    const replacements = {termsHash: 'b'.repeat(64), state: 'started', reservation: newId(),
      payee: '0x' + 'b'.repeat(64), amountOs: '1', feeCeilingOs: '2'};
    for (const [key, value] of Object.entries(replacements)) await refuse(doc => { doc.entries[id][key] = value; });
    for (const active of [null, other]) {
      writeFileSync(paths.journal, JSON.stringify({...saved, active}));
      await refusesWithoutChange(paths, () => another().open(), holderError);
    }
  }
});

test('an unknown write state is never stored: it is refused on write and on reopen', async t => {
  for (const write of ['payment', 'agreementAnchor']) {
    const {journal, paths, another} = setup(t);
    const id = newId(), held = entry({...walletFields(id), [write]: 'issued'});
    await journal.open();
    const saved = await journal.update(doc => { doc.entries[id] = held; doc.active = id; });
    for (const bad of [{[write]: 'unknown'}, {state: 'outcome_unknown'}]) {
      const wrong = {...held, ...bad};
      await refusesWithoutChange(paths, () => journal.update(doc => { doc.entries[id] = wrong; }), {code: 'purchase_journal_write_refused'});
      assert.equal((await another().open()).entries[id][write], 'issued');
      writeFileSync(paths.journal, JSON.stringify({...saved, entries: {[id]: wrong}}));
      await refusesWithoutChange(paths, () => another().open(), {code: 'purchase_journal_unreadable'});
      writeFileSync(paths.journal, JSON.stringify(saved));
    }
  }
});

test('every journal of version 1 or 2 is refused whatever it holds, and its bytes stay the same', async t => {
  const {journal, paths, another} = setup(t);
  assert.equal((await journal.open()).version, 3);
  const id = randomUUID(), old = {...EMPTY, version: 1, purchases: {}}, own = newId();
  const record = value => JSON.stringify({...old, purchases: {[id]: value}});
  const status = record({status: 'wallet_outcome_unknown'});
  const invalid = Buffer.from(status);
  invalid[invalid.indexOf('wallet')] = 0xff;
  const earlier = {code: 'purchase_journal_unreadable', earlierVersion: true};
  const marker = readFileSync(paths.marker);
  for (const bytes of [JSON.stringify(old), status, status.replace('"status"', '"status":"started","status"'), invalid,
    record({purchaseId: id, status: 'started', coords: {listingId: 'listing', version: 1},
      terms: {price: {amount: '1', currency: 'DEM'}}, request: 'test', feeCeiling: '0.3', termsHash: 'a'.repeat(64),
      startHash: null, expiresAt: 100, evidenceMode: 'keystore-purchase-only', verification: {}, railResolution: null,
      jobId: null, intent: null, anchor: null, startReceipt: null, receipt: null, createdAt: 1, updatedAt: 2}),
    JSON.stringify({...old, note: 'extra'}), JSON.stringify({...EMPTY, version: 2}), JSON.stringify({...EMPTY, version: 2, store: STORE}),
    JSON.stringify({...old, version: 2, revision: 7, active: id, entries: {[id]: entry({...walletFields(randomUUID()), payment: 'issued'}), [own]: entry(walletFields(own))},
      purchases: {[id]: {status: 'started'}}})]) {
    writeFileSync(paths.journal, bytes);
    await refusesWithoutChange(paths, () => another().open(), earlier);
    await refusesWithoutChange(paths, () => journal.read(), earlier);
    assert.deepEqual(readFileSync(paths.marker), marker);
    assert.equal(existsSync(paths.lock), false);
  }
  writeFileSync(paths.lock, 'held');
  await refusesWithoutChange(paths, () => another().open(), {code: 'journal_locked'});
  assert.equal(readFileSync(paths.lock, 'utf8'), 'held');
});

test('an optional reservation section may be absent or empty, and one of another shape is refused on write and on reopen', async t => {
  const {journal, paths, another} = setup(t);
  const row = {stage: 'anchor', key: JSON.stringify(['purchase', 'anchor']), purchaseId: 'purchase', intentId: 'intent',
    state: 'open', parts: {priceOs: '0', networkFeeOs: '1', storageFeeOs: '2'}};
  await journal.open();
  const saved = await journal.update(doc => { doc.reservations = [row]; });
  for (const change of [
    d => { d.reservations = {}; }, d => { d.moves = {}; }, d => { d.reservations[0].code = {}; },
    d => { d.reservations[0].ledgerRevision = {}; }, d => { d.reservations[0].binding = []; },
    d => { d.reservations[0].binding = {operationId: {}}; }, d => { delete d.reservations[0].parts; },
  ]) {
    await refusesWithoutChange(paths, () => journal.update(change), {code: 'purchase_journal_write_refused'});
    const wrong = structuredClone(saved);
    change(wrong);
    writeFileSync(paths.journal, JSON.stringify(wrong));
    await refusesWithoutChange(paths, () => another().open(), {code: 'purchase_journal_unreadable'});
    writeFileSync(paths.journal, JSON.stringify(saved));
  }
  await journal.update(d => { d.reservations[0].binding = {}; d.moves = []; });
  assert.deepEqual((await another().open()).reservations, [{...row, binding: {}}]);
});

const ownerRequired = {code: 'purchase_lane_owner_required'};
const nestedWrite = {code: 'journal_update_not_locked'};
const nothing = () => {};
const purchase = {purchaseId: 'purchase', priceOs: 1n, storageReserveOs: 0n};

async function reservationLane(journal, dir) {
  const {createReservationLane} = await import('../../src/reservation-lane.mjs');
  const {SpendLedger} = await import('../../dist/spend.js');
  const clock = () => new Date(0);
  return createReservationLane({journal, ledger: new SpendLedger(dir, 50_000_000_000n, clock), clock});
}

test("Wallet owners nest explicitly, queue outside callers and expire on return", async t => {
  const {journal: j, another} = setup(t), other = another();
  await j.open();
  const start = Promise.withResolvers(), end = Promise.withResolvers();
  let called = false;
  const held = j.withLock(async owner => {
    assert.ok(j.isLive(owner));
    assert.equal(await j.withLock(o => o, {owner}), owner);
    await assert.rejects(other.withLock(assert.fail, {owner}), ownerRequired);
    const unawaited = j.withLock(assert.fail);
    await assert.rejects(j.withLock(assert.fail), nestedWrite);
    await assert.rejects(unawaited, nestedWrite);
    const views = [];
    await Promise.all([1, 2].map(n => j.updateUnderOwner(owner, doc => {
      assert.equal(doc.revision, n - 1);
      views.push(j.liveView().revision);
    })));
    assert.deepEqual(views, [0, 1]);
    assert.equal(j.liveView().revision, 2);
    start.resolve(owner);
    await end.promise;
  });
  const owner = await Promise.race([start.promise, held]);
  const queued = j.withLock(() => { called = true; });
  await Promise.resolve();
  assert.equal(called, false);
  end.resolve();
  await Promise.all([held, queued]);
  assert.ok(called);
  assert.equal(j.isLive(owner), false);
  assert.throws(j.liveView, ownerRequired);
  await assert.rejects(j.withLock(assert.fail, {owner}), ownerRequired);
});

test("journal owner callback guard rejects an escaped live owner", async t => {
  // The identity of the held lock file is all that these checks may read. Every other call to node:fs counts.
  let calls = 0, lockFd = null;
  const isLockRead = (name, target) => (name === 'fstatSync' && lockFd !== null && target === lockFd) || (name === 'lstatSync' && target === paths.lock);
  const counted = Object.fromEntries(Object.entries(fs).map(([k, v]) =>
    [k, typeof v !== 'function' ? v : (...args) => {
      if (!isLockRead(k, args[0])) calls++;
      const result = v(...args);
      if (k === 'openSync' && args[0] === paths.lock) lockFd = result;
      return result;
    }]));
  const {journal: j, another, paths} = setup(t, counted), foreign = another();
  await j.open();
  const start = Promise.withResolvers(), end = Promise.withResolvers();
  const held = j.withLock(async owner => {
    const before = calls;
    assert.equal(j.isInOwnerCallback(owner), true);
    await Promise.resolve();
    assert.equal(j.isInOwnerCallback(owner), true);
    await j.withLock(o => assert.equal(j.isInOwnerCallback(o), true), {owner});
    assert.equal(foreign.isInOwnerCallback(owner), false);
    for (const token of [null, undefined, {}]) assert.equal(j.isInOwnerCallback(token), false);
    start.resolve(owner);
    await end.promise;
    assert.equal(calls, before);
  });
  const owner = await Promise.race([start.promise, held]);
  assert.equal(j.isLive(owner), true);
  assert.equal(j.isInOwnerCallback(owner), false);
  await j.withLock(o => assert.equal(j.isInOwnerCallback(o), false), {owner});
  end.resolve();
  await held;
  assert.equal(j.isInOwnerCallback(owner), false);
});

test('an owner is live only while the lock path names the held file, and nothing is written after that', async t => {
  const h = setup(t), {journal: j, paths} = h, moved = paths.lock + '.moved';
  await j.open();
  assert.equal(j.isLockLost(), false, 'no lock is held');
  await j.withLock(async owner => {
    const before = readFileSync(paths.journal, 'utf8');
    fs.renameSync(paths.lock, moved);
    for (const replace of [() => {}, () => writeFileSync(paths.lock, '{"pid":1}')]) {
      replace();
      assert.deepEqual([j.isLockLost(), j.isLive(owner), j.isInOwnerCallback(owner)], [true, false, false]);
      assert.throws(j.liveView, ownerRequired);
      assert.throws(() => j.approvalView(owner), ownerRequired);
      await assert.rejects(j.withLock(assert.fail, {owner}), ownerRequired);
      await assert.rejects(j.updateUnderOwner(owner, assert.fail), ownerRequired);
      for (const free of [j.withdrawPaymentClaim, j.releaseIssuedPayment]) await assert.rejects(free(owner, {purchaseId: 'p', to: 'done', expectedRevision: 0, isProven: assert.fail}), ownerRequired);
    }
    assert.equal(readFileSync(paths.journal, 'utf8'), before);
    fs.renameSync(moved, paths.lock);
    assert.deepEqual([j.isLockLost(), j.isLive(owner)], [false, true], 'the held file is back at its path');
    // The file goes away while the mutator runs, so the save after it is refused.
    await assert.rejects(j.updateUnderOwner(owner, () => { fs.renameSync(paths.lock, moved); }), ownerRequired);
    assert.equal(readFileSync(paths.journal, 'utf8'), before);
    assert.deepEqual(temps(h.dir), []);
  });
  assert.equal(j.isLockLost(), false, 'the lock was given back');
});

test("Owner writes publish only durable revisions and reconcile an uncertain rename on reacquisition", async t => {
  const fault = faultyFs(), {journal: j, paths, dir, onDisk} = setup(t, fault.fs);
  await j.open();
  const pause = Promise.withResolvers(), resume = Promise.withResolvers();
  const lane = await reservationLane({...j, async updateUnderOwner(...args) {
    if (j.liveView().revision === 1) { pause.resolve(); await resume.promise; }
    return j.updateUnderOwner(...args);
  }}, dir);
  const bytes = () => readFileSync(paths.journal), uncertain = {code: 'purchase_journal_commit_uncertain'};
  const dead = await j.withLock(async owner => {
    const initial = j.liveView();
    let linked = false;
    const pending = lane.reserveForPurchase(owner, purchase);
    assert.ok(pending instanceof Promise);
    const result = pending.then(() => { linked = true; });
    await Promise.race([pause.promise, result]);
    assert.equal(linked, false);
    const open = j.liveView();
    assert.ok(Object.isFrozen(open.reservations[0].parts));
    assert.deepEqual(open.reservations.map(r => r.state), ['open', 'open']);
    assert.deepEqual(onDisk().reservations, open.reservations);
    resume.resolve();
    await result;
    const view = j.liveView(), before = bytes();
    assert.deepEqual([initial.revision, open.revision, view.revision], [0, 1, 2]);
    assert.deepEqual(view.reservations.map(r => [r.state, r.ledgerRevision]), [['linked', 0], ['linked', 0]]);
    assert.deepEqual(onDisk().reservations, view.reservations);
    await assert.rejects(j.update(assert.fail), nestedWrite);
    await assert.rejects(j.updateUnderOwner(owner, () => j.updateUnderOwner(owner, assert.fail)), nestedWrite);
    const cause = new Error('stop');
    await assert.rejects(j.updateUnderOwner(owner, () => { throw cause; }), e => e === cause);
    for (const section of ['reservations', 'moves']) {
      await assert.rejects(j.updateUnderOwner(owner, doc => { doc[section] = [{extra: true}]; }),
        {code: 'purchase_journal_field_unknown', path: section + '.0.extra'});
    }
    assert.deepEqual(bytes(), before);
    writeFileSync(paths.journal, changed(before, d => { d.revision++; }));
    const moved = bytes(), conflict = 'purchase_journal_conflict';
    await assert.rejects(j.updateUnderOwner(owner, assert.fail), {code: conflict, message: conflict});
    assert.deepEqual(bytes(), moved);
    assert.equal(j.liveView(), view);
    writeFileSync(paths.journal, before);
    fault.arm('fsync', paths.directory);
    await assert.rejects(j.updateUnderOwner(owner, nothing), uncertain);
    assert.throws(j.liveView, uncertain);
    await assert.rejects(j.updateUnderOwner(owner, assert.fail), uncertain);
    assert.throws(() => lane.coverage({...purchase, stage: 'anchor'}), uncertain);
    return owner;
  });
  const saved = bytes();
  await assert.rejects(j.updateUnderOwner(dead, assert.fail), ownerRequired);
  assert.deepEqual(bytes(), saved);
  await j.withLock(() => {
    assert.equal(j.liveView().revision, 3);
    assert.equal(j.liveView().reservations.length, 2);
    assert.deepEqual(fault.fsyncs.slice(-2), [paths.journal, paths.directory]);
  });
});

test("Existing journal entries and the active holder survive the first reservation without a format change", async t => {
  const {journal: j, paths, dir} = setup(t);
  const id = newId(), active = withWrite('agreementAnchor', 'issued');
  const old = {...EMPTY, revision: 3, store: STORE, entries: {[id]: active}, active: id};
  const bytes = JSON.stringify(old, null, 2);
  writeFileSync(paths.journal, bytes);
  writeFileSync(paths.marker, '');
  assert.deepEqual(await j.open(), old);
  assert.deepEqual(await j.read(), old);
  await j.withLock(() => assert.deepEqual(j.liveView(), {revision: 3, store: STORE, reservations: [], moves: [], settlementIntents: [], resolutionAudit: [], entries: old.entries}));
  assert.equal(readFileSync(paths.journal, 'utf8'), bytes);
  assert.deepEqual(await j.update(nothing), {...old, revision: 4});
  const lane = await reservationLane(j, dir);
  await j.withLock(owner => lane.reserveForPurchase(owner, purchase));
  const {reservations, moves, ...kept} = await j.read();
  assert.deepEqual(kept, {...old, revision: 6});
  assert.equal(reservations.length, 2);
  assert.deepEqual(moves, []);
});

test("Owner writes protect issued entries, stale handles and callbacks ending mid-write", async t => {
  const {journal: j, another, paths} = setup(t), stale = another(), id = newId();
  await stale.open();
  await j.open();
  await j.update(doc => { doc.active = id; doc.entries[id] = withWrite('payment', 'issued'); });
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  let pending, queued;
  await stale.withLock(async owner => {
    const before = readFileSync(paths.journal), view = stale.liveView();
    for (const edit of [() => true, d => { d.revision++; }, d => { d.store = null; }])
      await assert.rejects(stale.updateUnderOwner(owner, edit), {code: 'purchase_journal_write_refused'});
    for (const edit of [d => { delete d.entries[id]; }, d => { d.entries[id].payment = 'done'; },
      d => { d.entries[id].agreementAnchor = 'failed'; }])
      await assert.rejects(stale.updateUnderOwner(owner, edit), {code: 'purchase_journal_active_holder_invalid'});
    assert.deepEqual(readFileSync(paths.journal), before);
    assert.equal(stale.liveView(), view);
    await stale.updateUnderOwner(owner, nothing);
    pending = stale.updateUnderOwner(owner, async () => { started.resolve(); await gate.promise; });
    queued = stale.updateUnderOwner(owner, assert.fail);
    await started.promise;
  });
  const saved = readFileSync(paths.journal);
  gate.resolve();
  await Promise.all([pending, queued].map(p => assert.rejects(p, ownerRequired)));
  await assert.rejects(stale.update(assert.fail), {code: 'purchase_journal_conflict'});
  assert.deepEqual(readFileSync(paths.journal), saved);
});

test("A new wallet gets no owner before open and a lost journal refuses the callback", async t => {
  const {journal: j, paths} = setup(t);
  await j.withLock(async owner => {
    assert.equal(owner, undefined);
    assert.equal(j.isLive(owner), false);
    await assert.rejects(j.updateUnderOwner(owner, assert.fail), ownerRequired);
    assert.equal(existsSync(paths.journal), false);
    assert.deepEqual(await j.open(), EMPTY);
  });
  fs.unlinkSync(paths.journal);
  await assert.rejects(j.withLock(assert.fail), {code: 'purchase_journal_missing_reconciliation_required'});
});

const conflict = {code: 'purchase_journal_conflict', message: 'purchase_journal_conflict'};
const uncertainCommit = {code: 'purchase_journal_commit_uncertain'};
const writeRefused = {code: 'purchase_journal_write_refused'};
const unknownField = {code: 'purchase_journal_field_unknown'};

/** Count a write as soon as the writer tries to create a temporary file. */
async function observedJournal(t) {
  const fault = faultyFs(), fixture = setup(t, fault.fs);
  await fixture.journal.open();
  const opens = t.mock.method(fault.fs, 'openSync').mock;
  const reads = t.mock.method(fault.fs, 'readSync').mock;
  // One journal read takes several readSync calls. Only its first call fills the buffer from offset 0.
  const journalReads = () => reads.calls.filter(call => call.arguments[2] === 0).length;
  const bytes = () => readFileSync(fixture.paths.journal);
  const writes = () => opens.calls.filter(call => call.arguments[0].endsWith('.tmp')).length;
  function reset() {
    opens.resetCalls();
    reads.resetCalls();
    fault.fsyncs.length = 0;
  }
  function assertIdle() {
    assert.equal(reads.callCount(), 0);
    assert.equal(opens.callCount(), 0);
    assert.deepEqual(fault.fsyncs, []);
  }
  reset();
  return {...fixture, fault, bytes, journalReads, writes, reset, assertIdle};
}

test("owner-scoped journal update refuses a stale disk revision before the mutator with no write", async t => {
  const {journal, paths, bytes, writes, fault} = await observedJournal(t);
  const edit = t.mock.fn(nothing);
  async function refuse(owner, expectedRevision) {
    const before = bytes(), view = journal.liveView();
    await assert.rejects(journal.update(edit, {owner, expectedRevision}), conflict);
    assert.equal(edit.mock.callCount(), 0);
    assert.equal(writes(), 0);
    assert.deepEqual(fault.fsyncs, []);
    assert.deepEqual(bytes(), before);
    assert.equal(journal.liveView(), view);
  }
  await journal.withLock(async owner => {
    await refuse(owner, 1);
    writeFileSync(paths.journal, JSON.stringify({...EMPTY, revision: 1}));
    await refuse(owner, 0);
    await refuse(owner, 1);
  });
  writeFileSync(paths.journal, JSON.stringify({...EMPTY, revision: Number.MAX_SAFE_INTEGER}));
  await journal.withLock(owner => refuse(owner, Number.MAX_SAFE_INTEGER));
});

test("owner-scoped journal update refuses a foreign or forged owner with no write", async t => {
  const {journal, another, bytes, reset, assertIdle} = await observedJournal(t);
  const before = bytes(), edit = t.mock.fn(nothing);
  for (const options of [{}, null, false, 0, 'bad', {expectedRevision: -1}, {owner: {}, expectedRevision: 0}])
    await assert.rejects(journal.update(edit, options), nestedWrite);
  assertIdle();
  const foreign = another();
  await journal.withLock(async owner => {
    reset();
    await assert.rejects(foreign.update(edit, {owner, expectedRevision: 0}), nestedWrite);
    await assert.rejects(journal.update(edit, {owner: {...owner}, expectedRevision: -1}), nestedWrite);
    for (const expectedRevision of [undefined, null, '0', -1, 0.5, NaN, Number.MAX_SAFE_INTEGER + 1])
      await assert.rejects(journal.update(edit, {owner, expectedRevision}),
        {name: 'TypeError', message: 'expected_revision_invalid'});
    assertIdle();
  });
  assert.equal(edit.mock.callCount(), 0);
  assert.deepEqual(bytes(), before);
});

test("owner-scoped journal update commits once at the matching revision and returns the frozen next snapshot", async t => {
  const {journal, another, paths, writes, fault, onDisk} = await observedJournal(t);
  const id = newId();
  await journal.withLock(async owner => {
    const view = journal.liveView();
    const edit = t.mock.fn(async doc => {
      assert.deepEqual(doc, EMPTY);
      doc.entries[id] = entry();
      await Promise.resolve();
      assert.equal(journal.liveView(), view);
      assert.equal(writes(), 0);
      await assert.rejects(journal.update(nothing, {owner, expectedRevision: 0}), nestedWrite);
    });
    const saved = await journal.update(edit, {owner, expectedRevision: 0});
    assert.equal(edit.mock.callCount(), 1);
    assert.deepEqual(saved, {...EMPTY, revision: 1, entries: {[id]: entry()}});
    assert.ok(Object.isFrozen(saved) && Object.isFrozen(saved.entries) && Object.isFrozen(saved.entries[id]));
    assert.deepEqual(onDisk(), saved);
    assert.equal(writes(), 1);
    assert.equal(fault.fsyncs.length, 2);
    assert.match(fault.fsyncs[0], /\.tmp$/);
    assert.equal(fault.fsyncs[1], paths.directory);
  });
  const reopened = another();
  assert.equal((await reopened.open()).revision, 1);
  await reopened.withLock(owner => assert.rejects(reopened.update(assert.fail, {owner, expectedRevision: 0}), conflict));
  assert.equal(writes(), 1);
  assert.equal((await journal.update(nothing, undefined)).revision, 2);
});

test("owner-scoped journal update outside its live withLock callback refuses with no write", async t => {
  const {journal, another, bytes, writes, reset, assertIdle} = await observedJournal(t);
  const expired = await journal.withLock(owner => owner);
  const before = bytes(), edit = t.mock.fn(nothing);
  reset();
  await assert.rejects(journal.update(edit, {owner: expired, expectedRevision: 0}), nestedWrite);
  assertIdle();
  assert.deepEqual(bytes(), before);
  for (const lane of [false, true]) {
    const started = Promise.withResolvers(), resume = Promise.withResolvers();
    let pending, queued;
    await journal.withLock(async owner => {
      const expectedRevision = journal.liveView().revision;
      const write = mutate => lane ? journal.updateUnderOwner(owner, mutate)
        : journal.update(mutate, {owner, expectedRevision});
      pending = write(async () => { started.resolve(); await resume.promise; });
      await Promise.race([started.promise, pending]);
      queued = write(edit);
    });
    const other = another();
    await other.open();
    await other.update(nothing);
    const committed = bytes();
    reset();
    resume.resolve();
    const refusal = lane ? ownerRequired : nestedWrite;
    const outcomes = await Promise.allSettled([pending, queued]);
    assert.equal(edit.mock.callCount(), 0);
    assert.equal(writes(), 0);
    assertIdle();
    assert.deepEqual(bytes(), committed);
    for (const outcome of outcomes) {
      assert.equal(outcome.status, 'rejected');
      assert.equal(outcome.reason.code, refusal.code);
    }
  }
});

test("two owner-scoped journal updaters at one revision have exactly one winner", async t => {
  for (const sameOwner of [false, true]) {
    const {journal, another, onDisk, writes, journalReads, reset} = await observedJournal(t);
    const second = another(), {revision: expectedRevision} = await second.read();
    const started = Promise.withResolvers(), resume = Promise.withResolvers();
    const winner = t.mock.fn(async () => { started.resolve(); await resume.promise; });
    const loser = t.mock.fn(nothing);
    const compete = (writer, owner) => writer.update(loser, {owner, expectedRevision});
    let secondResult;
    const first = journal.withLock(async owner => {
      reset();
      const pending = journal.update(winner, {owner, expectedRevision});
      await Promise.race([started.promise, pending]);
      if (sameOwner) {
        secondResult = Promise.allSettled([compete(journal, owner)]);
        await checkWaiting();
      }
      return pending;
    });
    async function checkWaiting() {
      await nextTurn();
      assert.equal(journalReads(), 1);
      assert.equal(writes(), 0);
      assert.equal(loser.mock.callCount(), 0);
      resume.resolve();
    }
    if (!sameOwner) {
      await Promise.race([started.promise, first]);
      secondResult = Promise.allSettled([second.withLock(owner => compete(second, owner))]);
      await checkWaiting();
    }
    assert.equal((await first).revision, 1);
    const [outcome] = await secondResult;
    assert.equal(outcome.status, 'rejected');
    assert.equal(outcome.reason.code, conflict.code);
    assert.equal(winner.mock.callCount(), 1);
    assert.equal(loser.mock.callCount(), 0);
    assert.equal(writes(), 1);
    assert.deepEqual(onDisk(), {...EMPTY, revision: 1});
  }
});

test("a plain nested journal update still refuses immediately and a foreign process cannot take the wallet lock", async t => {
  const {journal, keystorePath, bytes, writes} = await observedJournal(t);
  const before = bytes();
  await journal.withLock(async () => {
    await assert.rejects(journal.update(nothing), nestedWrite);
    await assert.rejects(journal.update(assert.fail, undefined), nestedWrite);
  });
  const source = `
    const {createPurchaseJournal} = await import(process.argv[1]);
    const journal = createPurchaseJournal({keystorePath: process.argv[2]});
    await journal.open();
    await journal.withLock(() => new Promise(resolve => {
      process.once('message', resolve);
      process.send('locked');
    }));
  `;
  const moduleUrl = new URL('../../src/journal.mjs', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', source, moduleUrl, keystorePath],
    {stdio: ['ignore', 'ignore', 'inherit', 'ipc']});
  const exit = once(child, 'exit');
  try {
    const [ready] = await Promise.race([once(child, 'message'), exit]);
    assert.equal(ready, 'locked');
    await assert.rejects(journal.withLock(assert.fail), {code: 'journal_locked'});
    await assert.rejects(journal.update(assert.fail), {code: 'journal_locked'});
  } finally {
    if (child.connected) child.send('release');
    assert.deepEqual(await exit, [0, null]);
  }
  assert.equal(writes(), 0);
  assert.deepEqual(bytes(), before);
});

test("owner-scoped journal update preserves invalid-proposal and uncertain-commit refusals", async t => {
  const {journal, another, paths, bytes, writes, reset, assertIdle, fault, onDisk} = await observedJournal(t);
  const id = newId(), issued = withWrite('payment', 'issued');
  await journal.update(doc => { doc.active = id; doc.entries[id] = issued; });
  const before = bytes();
  await journal.withLock(async owner => {
    reset();
    const view = journal.liveView();
    const update = edit => journal.update(edit, {owner, expectedRevision: 1});
    const failure = new Error('edit stopped');
    await assert.rejects(update(async () => { throw failure; }), error => error === failure);
    await assert.rejects(update(null), TypeError);
    for (const edit of [() => true, doc => { doc.revision++; }, doc => { doc.entries = null; }])
      await assert.rejects(update(edit), writeRefused);
    await assert.rejects(update(doc => { doc.extra = true; }), unknownField);
    for (const edit of [doc => { doc.entries[id].payment = 'done'; }, doc => { delete doc.entries[id]; },
      doc => { doc.entries[id].agreementAnchor = 'failed'; }])
      await assert.rejects(update(edit), holderError);
    assert.deepEqual(bytes(), before);
    const uncalled = t.mock.fn(nothing);
    fault.arm('read', paths.journal);
    await assert.rejects(update(uncalled), e => e.code === 'purchase_journal_unreadable' && e.cause?.code === 'EIO');
    for (const [invalid, error] of [['{', {code: 'purchase_journal_unreadable'}],
      [JSON.stringify({...EMPTY, entries: null}), {code: 'purchase_journal_unreadable'}],
      [JSON.stringify({...onDisk(), extra: true}), unknownField]]) {
      writeFileSync(paths.journal, invalid);
      await assert.rejects(update(uncalled), error);
      assert.deepEqual(bytes(), Buffer.from(invalid));
    }
    writeFileSync(paths.journal, before);
    assert.equal(uncalled.mock.callCount(), 0);
    assert.equal(writes(), 0);
    assert.equal(journal.liveView(), view);
    for (const point of ['write', 'fsync', 'rename']) {
      reset();
      fault.arm(point, /\.tmp$/);
      await assert.rejects(update(nothing), {code: 'EIO'});
      assert.equal(writes(), 1);
      assert.deepEqual(temps(paths.directory), []);
      assert.deepEqual(bytes(), before);
      assert.equal(journal.liveView(), view);
      assert.equal((await another().read()).revision, 1);
    }
    reset();
    fault.arm('fsync', paths.directory);
    await assert.rejects(update(nothing), e => e.code === uncertainCommit.code && e.cause?.code === 'EIO');
    assert.equal(writes(), 1);
    assert.equal(onDisk().revision, 2);
    reset();
    await assert.rejects(update(uncalled), uncertainCommit);
    assert.equal(uncalled.mock.callCount(), 0);
    assertIdle();
  });
  await journal.withLock(async owner => {
    assert.equal(journal.liveView().revision, 2);
    assert.deepEqual(fault.fsyncs, [paths.journal, paths.directory]);
    await assert.rejects(journal.update(assert.fail, {owner, expectedRevision: 1}), conflict);
  });
  assert.equal(writes(), 0);
});

test("owner-scoped journal commit advances the live view before a second lane write", async t => {
  const {journal, paths, writes, onDisk, fault, reset, assertIdle} = await observedJournal(t);
  await journal.withLock(async owner => {
    const move = {stage: 'payment', key: 'purchase', moveId: 'purchase:payment', state: 'open'};
    await journal.update(doc => { doc.moves = [move]; }, {owner, expectedRevision: 0});
    assert.equal(journal.liveView().revision, 1);
    assert.deepEqual(journal.liveView().moves, [move]);
    const saved = await journal.updateUnderOwner(owner, doc => { doc.moves[0].state = 'done'; });
    assert.equal(saved.revision, 2);
    assert.equal(writes(), 2);
    assert.deepEqual(onDisk(), saved);
    const view = journal.liveView();
    assert.equal(view.revision, 2);
    assert.equal(view.moves[0].state, 'done');
    assert.ok(Object.isFrozen(view) && Object.isFrozen(view.moves[0]));
    const started = Promise.withResolvers(), resume = Promise.withResolvers();
    const lane = journal.updateUnderOwner(owner, async () => { started.resolve(); await resume.promise; });
    await started.promise;
    const pending = journal.update(assert.fail, {owner, expectedRevision: 2});
    resume.resolve();
    assert.equal((await lane).revision, 3);
    await assert.rejects(pending, conflict);
    assert.equal(writes(), 3);
    fault.arm('fsync', paths.directory);
    await assert.rejects(journal.update(nothing, {owner, expectedRevision: 3}), uncertainCommit);
    assert.equal(writes(), 4);
    reset();
    assert.throws(() => journal.liveView(), uncertainCommit);
    await assert.rejects(journal.updateUnderOwner(owner, assert.fail), uncertainCommit);
    assertIdle();
  });
});

test("owner-scoped journal update refuses an escaped live owner outside its callback context", async t => {
  const {journal, reset, assertIdle, bytes} = await observedJournal(t);
  const start = Promise.withResolvers(), end = Promise.withResolvers();
  const held = journal.withLock(owner => { start.resolve(owner); return end.promise; });
  const owner = await Promise.race([start.promise, held]);
  const before = bytes(), edit = t.mock.fn(nothing);
  try {
    assert.equal(journal.isLive(owner), true);
    assert.equal(journal.isInOwnerCallback(owner), false);
    reset();
    const result = journal.update(edit, {owner, expectedRevision: 0});
    await assert.rejects(Promise.race([result, nextTurn()]), nestedWrite);
    assertIdle();
  } finally {
    end.resolve();
    await held;
  }
  assert.equal(edit.mock.callCount(), 0);
  assert.deepEqual(bytes(), before);
});

const SDK_ID = 'pur_ABCDEFGHIJKLMNOP', OTHER_SDK_ID = 'pur_abcdef0123456_-Z';
const reservedEntry = reservation => entry(walletFields(reservation));

/** Tries a change as an update and as a file written by hand. Each is refused with the bytes unchanged and without naming the ID. */
async function refusesOnWriteAndOpen({journal, paths, another}, id, change) {
  const refusal = code => error => {
    assert.equal(error.code, code);
    assert.ok(id === '' || !inspect(error, {depth: null}).includes(id));
    return true;
  };
  await refusesWithoutChange(paths, () => journal.update(change), refusal('purchase_journal_write_refused'));
  const before = readFileSync(paths.journal), document = JSON.parse(before);
  change(document);
  writeFileSync(paths.journal, JSON.stringify(document));
  for (const operation of [() => another().open(), () => another().read()])
    await refusesWithoutChange(paths, operation, refusal('purchase_journal_unreadable'));
  writeFileSync(paths.journal, before);
}

test('an entry reserves only under its own SDK purchase ID', async t => {
  const world = setup(t), {journal, paths, another} = world, uuid = randomUUID();
  await journal.open();
  for (const [id, reservation] of [[SDK_ID, uuid], [SDK_ID, OTHER_SDK_ID], [uuid, SDK_ID], [uuid, uuid], [uuid, randomUUID()]])
    await refusesOnWriteAndOpen(world, reservation, doc => { doc.entries[id] = reservedEntry(reservation); });
  await refusesOnWriteAndOpen(world, uuid, doc => { doc.entries[uuid] = entry(); });
  await refusesWithoutChange(paths, () => journal.update(doc => { doc.entries[SDK_ID] = reservedEntry(uuid); doc.extra = true; }),
    {code: 'purchase_journal_field_unknown', path: 'extra'});
  const allowed = {[SDK_ID]: reservedEntry(SDK_ID), [OTHER_SDK_ID]: entry()};
  for (const [id, value] of Object.entries(allowed)) {
    await journal.update(doc => { doc.entries[id] = value; });
    assert.deepEqual((await another().open()).entries[id], value);
  }
  assert.deepEqual((await another().open()).entries, allowed);
});

test('an entry or active holder with an unknown ID form is refused on write and on reopen', async t => {
  const world = setup(t);
  await world.journal.open();
  for (const id of [SDK_ID.slice(0, -1), SDK_ID + 'Q', SDK_ID.replace('pur_', 'PUR_'), SDK_ID + ' ', SDK_ID.replace('pur_', 'bad_'),
    'a'.repeat(35), 'a'.repeat(37), randomUUID(), '../x', '']) {
    await refusesOnWriteAndOpen(world, id, doc => { doc.entries[id] = entry(); });
    await refusesOnWriteAndOpen(world, id, doc => { doc.entries[id] = entry(); doc.active = id; });
  }
});

test('the purchase store takes only the SDK purchase ID, and the journal holds no purchase records', async t => {
  const {journal, keystorePath, paths, another} = setup(t);
  await journal.open();
  const opened = await openStore(journal, keystorePath), store = opened.savedPurchases;
  t.after(() => opened.close());
  assert.equal(await store.savePurchase(SDK_ID, {status: 'started'}), 1);
  for (const call of [() => store.savePurchase(randomUUID(), {status: 'started'}), () => store.getPurchase(randomUUID())])
    await refusesWithoutChange(paths, call, {code: 'purchase_record_refused'});
  assert.deepEqual(await store.listPurchases(), [{purchaseId: SDK_ID, record: {status: 'started'}}]);
  const field = {code: 'purchase_journal_field_unknown', path: 'purchases'};
  for (const purchases of [{}, {[SDK_ID]: {status: 'started'}}]) {
    await refusesWithoutChange(paths, () => journal.update(doc => { doc.purchases = purchases; }), field);
    const before = readFileSync(paths.journal);
    writeFileSync(paths.journal, JSON.stringify({...JSON.parse(before), purchases}));
    await refusesWithoutChange(paths, () => another().open(), field);
    writeFileSync(paths.journal, before);
  }
});

// --- The size bound, on version 3 ---
/** The exact refusal of a file over the bound, or of an update that would pass it. */
const tooLarge = (update = '') => error => {
  assert.deepEqual([error.code, error.message, Object.hasOwn(error, 'cause')], ['purchase_journal_invalid', `purchase journal${update} larger than 1048576 bytes`, false]);
  return true;
};
/** Valid JSON of exactly `bytes`, filled with spaces before its last brace. */
const padded = (document, bytes) => {
  const json = JSON.stringify(document);
  return json.slice(0, -1) + ' '.repeat(bytes - Buffer.byteLength(json)) + '}';
};
const CREATE = '1:anchor-create';
const boundTo = (id, binding = approvalsOf(id).approval1) => section => addBinding(section, {purchaseId: id, approval: 1, binding});
const requested = id => section => addIntent(section, {purchaseId: id, slot: CREATE, kept: keptRequest(paidRequest(id, 'anchor-create'))});
const closedBy = (id, journal) => section => closeSlots(section, {purchaseId: id, approval: 1, closedRevision: journal.liveView().revision + 1});
const sectionOf = ({approvals, useIntents}) => structuredClone({approvals, useIntents});
/** Brings a journal that `fillTo` left just under the bound to exactly the bound, by a longer key in its last row. */
const fillUp = journal => journal.update(doc => {
  doc.reservations.at(-1).key += 'k'.repeat(PURCHASE_JOURNAL_MAX_BYTES - Buffer.byteLength(JSON.stringify({...doc, revision: doc.revision + 1})));
});
/** The three ways to change the journal, each under the lock: a plain update, one with the expected revision and the owner's update. */
const writersOf = journal => ({
  plain: async change => { await journal.read(); return journal.update(change); },
  expected: change => journal.withLock(owner => journal.update(change, {owner, expectedRevision: journal.liveView().revision})),
  owner: change => journal.withLock(owner => journal.updateUnderOwner(owner, change)),
});

test('a journal file over PURCHASE_JOURNAL_MAX_BYTES is refused purchase_journal_invalid before it is parsed, one at the bound opens, and an update that would pass the bound is refused before the file changes', async t => {
  assert.equal(PURCHASE_JOURNAL_MAX_BYTES, 1_048_576);
  assert.deepEqual(Object.entries(journalModule).filter(([, value]) => value === PURCHASE_JOURNAL_MAX_BYTES).map(([name]) => name), ['PURCHASE_JOURNAL_MAX_BYTES']);
  const h = await observedJournal(t), {journal, paths, another, fault, bytes, writes, reset} = h, held = newId();
  const saved = await journal.update(doc => { doc.store = STORE; doc.entries[held] = entry(walletFields(held)); });
  const valid = bytes(), over = padded(saved, PURCHASE_JOURNAL_MAX_BYTES + 1), swapIn = () => writeFileSync(paths.journal, over);
  const {parse} = JSON;
  let parsed = 0;
  JSON.parse = (value, ...rest) => { if (String(value).length > PURCHASE_JOURNAL_MAX_BYTES) parsed++; return parse(value, ...rest); };
  try {
    const refuses = async run => {
      reset();
      await assert.rejects(run, tooLarge());
      assert.equal(readFileSync(paths.journal, 'utf8'), over);
      assert.deepEqual([writes(), parsed], [0, 0]);
      writeFileSync(paths.journal, valid);
    };
    swapIn();
    await refuses(() => another().open());
    swapIn();
    await refuses(() => journal.read());
    await journal.read();
    swapIn();
    await refuses(() => journal.update(assert.fail));
    for (const write of [owner => journal.update(assert.fail, {owner, expectedRevision: 1}), owner => journal.updateUnderOwner(owner, assert.fail)])
      await journal.withLock(async owner => { swapIn(); await refuses(() => write(owner)); });
    // After an uncertain commit the reconciling read meets the same bound.
    fault.arm('fsync', paths.directory);
    await assert.rejects(journal.update(nothing), uncertainCommit);
    swapIn();
    await refuses(() => journal.read());
    await assert.rejects(journal.update(assert.fail), uncertainCommit);
  } finally { JSON.parse = parse; }
  writeFileSync(paths.journal, padded(saved, PURCHASE_JOURNAL_MAX_BYTES));
  assert.deepEqual(await journal.open(), saved);

  // A journal near the bound, with several kinds of records in it.
  const [open, done] = [newId(), newId()];
  await journal.withLock(async owner => {
    for (const step of [boundTo(done), requested(done), closedBy(done, journal), boundTo(open), requested(open)]) await journal.updateApprovals(owner, step);
  });
  await fillTo(journal, PURCHASE_JOURNAL_MAX_BYTES - 100);
  const row = {stage: 'anchor', key: 'more', purchaseId: 'more', intentId: 'more', state: 'open', parts: {priceOs: '0', networkFeeOs: '0', storageFeeOs: '0'}};
  for (const [name, write] of Object.entries(writersOf(journal))) {
    const before = bytes(), {revision} = JSON.parse(before);
    reset();
    await assert.rejects(write(doc => { doc.reservations.push(row, row); }), tooLarge(' update'), name);
    assert.deepEqual([writes(), temps(h.dir), bytes().equals(before)], [0, [], true], name);
    await journal.withLock(async owner => {
      await assert.rejects(journal.updateUnderOwner(owner, doc => { doc.reservations.push(row, row); }), tooLarge(' update'));
      assert.equal(journal.liveView().revision, revision);
    });
    assert.equal((await another().open()).revision, revision);
  }

  // At the bound itself the approval records, both request bodies and every hash come back.
  const largest = await fillUp(journal), section = sectionOf(largest), before = bytes();
  assert.equal(before.length, PURCHASE_JOURNAL_MAX_BYTES);
  const reopened = await another().open();
  assert.deepEqual([sectionOf(reopened), reopened.store], [section, STORE]);
  const slot = section.useIntents[open][CREATE], kept = keptRequest(paidRequest(open, 'anchor-create'));
  assert.ok(slot.request && slot.originalRequest);
  assert.deepEqual([slot.request, slot.originalRequest], [kept.request, kept.originalRequest]);
  assert.equal(section.useIntents[done][CREATE].request, undefined);
  const rebound = requested(open)(boundTo(open, {...approvalsOf(open).approval1, expiresAt: approvalsOf(open).approval1.expiresAt + 1})({}));
  const unclosed = requested(done)(boundTo(done)({}));
  for (const [name, write] of Object.entries(writersOf(journal))) for (const other of [rebound, unclosed]) {
    reset();
    await assert.rejects(write(doc => { for (const key of ['approvals', 'useIntents']) Object.assign(doc[key], structuredClone(other[key])); }), {code: 'approval_transition_invalid'}, name);
    assert.deepEqual([writes(), bytes().equals(before)], [0, true], name);
  }
  for (const [name, write] of Object.entries(writersOf(journal))) {
    reset();
    await assert.rejects(write(doc => { doc.reservations.at(-1).key += 'k'; }), tooLarge(' update'), name);
    assert.deepEqual([writes(), bytes().equals(before)], [0, true], name);
  }

  const first = faultyFs(), fresh = setup(t, first.fs), created = t.mock.method(first.fs, 'openSync').mock;
  await fresh.journal.open();
  assert.equal(created.calls.filter(call => call.arguments[0].endsWith('.tmp')).length, 1);
  assert.deepEqual(readFileSync(fresh.paths.journal), Buffer.from(JSON.stringify(EMPTY)));
});

test('capacity exhaustion retains completed records and refuses a new approval', async t => {
  const h = await observedJournal(t), {paths, another, bytes, writes, reset} = h;
  let {journal} = h;
  const completed = Array.from({length: 20}, newId), last = newId();
  await journal.update(doc => { doc.store = STORE; doc.entries[completed[0]] = entry({...walletFields(completed[0]), payment: 'done', agreementAnchor: 'done'}); });
  await journal.withLock(async owner => {
    for (const id of completed) for (const step of [boundTo(id), requested(id), closedBy(id, journal)]) await journal.updateApprovals(owner, step);
  });
  const closed = sectionOf(JSON.parse(bytes()));
  // Room for one more binding and not for a second one or for a request.
  const size = section => Buffer.byteLength(JSON.stringify(section)), need = size(boundTo(last)(closed)) - size(closed);
  await fillTo(journal, PURCHASE_JOURNAL_MAX_BYTES - need - 100);
  await journal.withLock(async owner => {
    await journal.updateApprovals(owner, boundTo(last));
    assert.deepEqual(journal.approvalView(owner).approvals[last], boundTo(last)({}).approvals[last]);
  });
  const full = bytes(), {revision} = JSON.parse(full);
  for (let i = 0; i < 2; i++) {
    reset();
    for (const step of [boundTo(newId()), requested(last)]) await journal.withLock(async owner => {
      await assert.rejects(journal.updateApprovals(owner, step), tooLarge(' update'));
      assert.equal(journal.liveView().revision, revision);
    });
    assert.deepEqual([writes(), temps(h.dir), bytes().equals(full)], [0, [], true]);
    const section = sectionOf(await another().read());
    for (const id of completed) assert.deepEqual([section.approvals[id], section.useIntents[id]], [closed.approvals[id], closed.useIntents[id]]);
    // The same answers after a restart.
    journal = another();
    assert.equal((await journal.open()).revision, revision);
  }
  assert.equal(existsSync(paths.lock), false);
});

test('a journal with a UUID purchase id is refused, on a save and on open', async t => {
  const h = setup(t), {journal, paths, another, keystorePath} = h, uuid = randomUUID();
  await journal.open();
  const opened = await openStore(journal, keystorePath);
  t.after(() => opened.close());
  const under = (id, reservation) => doc => { doc.entries[id] = entry(walletFields(reservation)); };
  const changes = {
    'an entry': id => doc => { doc.entries[id] = entry(); },
    'the active holder': id => doc => { doc.entries[id] = entry(); doc.active = id; },
    'a full entry': id => under(id, id),
  };
  const bad = [...Object.entries(changes).map(([name, change]) => [name, change(uuid)]), ['only the active holder', doc => { doc.active = uuid; }],
    ['a reservation', under(SDK_ID, uuid)], ['another own ID', under(SDK_ID, OTHER_SDK_ID)]];
  for (const [name, change] of bad) {
    for (const write of Object.values(writersOf(journal))) await refusesWithoutChange(paths, () => write(change), {code: 'purchase_journal_write_refused'}, name);
    await refusesOnWriteAndOpen(h, uuid, change);
  }
  for (const [name, change] of Object.entries(changes)) for (const write of Object.values(writersOf(journal))) {
    await write(change(SDK_ID));
    assert.ok((await another().open()).entries[SDK_ID], name);
  }
  const {savedPurchases} = opened;
  for (const attempt of [() => savedPurchases.savePurchase(uuid, {status: 'started'}), () => savedPurchases.saveCharge(uuid, '1')])
    await refusesWithoutChange(paths, attempt, {code: 'purchase_record_refused'});
  assert.deepEqual([await savedPurchases.listPurchases(), await savedPurchases.getCharge(SDK_ID)], [[], null]);
});
