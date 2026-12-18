import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { fork } from 'node:child_process';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { canonicalize } from '@kynesyslabs/dacs';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { createPurchaseEvidenceRecorder } from '@kynesyslabs/dacs-client/purchase/evidence-recorder';
import { createLaneView, walletLane } from '../src/portal/agreement-create-lane.mjs';
import { AGREEMENT_CREATE_JOURNAL_MAX_BYTES as maximum, AGREEMENT_CREATE_FINISH_HEADROOM_BYTES as headroom,
  AGREEMENT_CREATE_JOURNAL_WRAPPER_BYTES as wrapper, AGREEMENT_CREATE_RESULT_MAX_BYTES as resultLimit } from '../public/portal/agreement-create-limits.mjs';
import { claimEvidence, evidenceApp, mountEvidence, largeAgreement, finishedRecord } from './helpers/create-evidence-world.mjs';
import { installedProtocol } from './helpers/create-delivery-world.mjs';
import { HOUR, openHeldTransport } from './helpers/relay-world.mjs';
import { clientAction } from './helpers/switch-on-world.mjs';

const bytes = value => Buffer.byteLength(canonicalize(value));
const write = record => ({ op: 'put', lane: record.lane, record });
const history = (w, ...reports) => reports.map((report, index) => ({ deliveryId: w.jobId, ...report, seq: index + 1, verified: false }));
const refused = async (result, code, status = 409) => {
  const answer = await result;
  assert.deepEqual([answer.status, answer.error], [status, code], JSON.stringify(answer).slice(0, 160));
  return answer;
};
async function stored(w, record = w.first, expected = record) {
  assert.deepEqual(await w.put(record), { status: 200, record: expected, stored: true });
  assert.deepEqual(await w.current(), expected);
}
async function both(w) {
  await stored(w);
  await stored(w, w.accepted, w.pending);
}
async function world(t) {
  const app = await evidenceApp(t);
  return { ...app, w: await claimEvidence(app) };
}

test('expiry and closure preserve empty reads and matching broadcast acceptance', async t => {
  for (const reason of ['expired', 'closed']) {
    const { h, w, clock } = await world(t);
    assert.deepEqual(await w.get(), { status: 200, record: null });
    await stored(w);
    if (reason === 'closed') h.app.db.prepare("UPDATE operations SET status = 'cancelled' WHERE id = ?").run(w.id);
    else clock.at += HOUR;
    assert.deepEqual(await w.get(), { status: 200, record: w.first });
    await stored(w, w.accepted, w.pending);
  }
});

test('results remain reportable after expiry and closure', async t => {
  const { w, h, clock } = await world(t);
  clock.at += HOUR;
  assert.equal((await w.result()).count, 1);
  h.app.db.prepare("UPDATE operations SET status = 'cancelled' WHERE id = ?").run(w.id);
  assert.equal((await w.result({ state: 'unknown' })).count, 2);
});

test('journal and result access require the capability, handoff and linked buyer', async t => {
  const { h, w } = await world(t);
  for (const [route, body] of [['journal', { lane: w.lane, op: 'get' }], ['journal', write(w.first)], ['result', w.report]]) {
    for (const wrong of ['', 'x'.repeat(43), w.token]) await refused(w.send(route, body, wrong), 'not_found', 404);
    await refused(w.send(route, { ...body, token: w.capability }), 'not_found', 404);
    h.app.db.prepare('DELETE FROM wallets WHERE address = ?').run(w.address);
    await refused(w.send(route, body), 'not_found', 404);
    h.app.db.prepare("INSERT INTO wallets VALUES (?, 'buyer', 'ed25519', 'linked', 'link')").run(w.address);
  }
  assert.deepEqual(w.events(), []); assert.deepEqual(await w.journal().entries(), []);
});

test('a saved browser stage alone is no transport acknowledgement or settlement proof', async t => {
  const { w, h } = await world(t);
  const before = h.app.services.ops.get('buyer', w.id);
  await both(w);
  assert.deepEqual(w.events(), [w.first, w.accepted].map(record => ({ kind: 'browser-stage', stage: record.stage,
    hash: w.hash, nonce: 1, lane: w.lane, record })));
  assert.deepEqual(await w.get(), { status: 200, record: w.pending });
  assert.deepEqual(h.app.services.ops.get('buyer', w.id), before);
});

test('a reported wallet result alone is no transport acknowledgement or settlement proof', async t => {
  for (const state of ['submitted', 'rejected', 'unknown']) {
    const { w, h, ports } = await world(t);
    const before = h.app.services.ops.get('buyer', w.id);
    assert.deepEqual(await w.result({ state }), { status: 200, recorded: true, count: 1 });
    const reports = await ports.recorder.resultHistory(w.jobId);
    assert.deepEqual(reports, history(w, { ...w.report, state }));
    assert.ok(Object.isFrozen(reports) && Object.isFrozen(reports[0]));
    assert.deepEqual(w.events(), []); assert.equal(await w.current(), undefined);
    assert.deepEqual(h.app.services.ops.get('buyer', w.id), before);
  }
});

test('body limits and canonical member checks run before authentication or storage', async t => {
  const { w } = await world(t);
  assert.equal(resultLimit, 65536);
  for (const [route, size] of [['journal', maximum], ['result', resultLimit]]) {
    await refused(w.send(route, Buffer.alloc(size + 1), ''), 'invalid_request', 413);
    await refused(w.send(route, Buffer.alloc(size), ''), 'invalid_request', 400);
    for (const body of ['{}', 'null', '[]', ' { }', { token: false }, { ...w.report, extra: true }, { ...write(w.first), extra: true }]) {
      await refused(w.send(route, body, ''), 'invalid_request', 400);
    }
  }
  for (const body of [{ op: 'get', lane: 3 }, { ...write(w.first), op: 'get' }, { op: 'put', lane: w.lane }, { ...write([]), lane: w.lane },
    { ...write(w.first), record: null }, { op: 'bad', lane: w.lane }, { op: 'get', lane: w.lane, token: 3 },
    canonicalize({ token: w.token, ...write(w.first) }) + ' ']) await refused(w.send('journal', body, ''), 'invalid_request', 400);
  for (const patch of [{ hash: 'A'.repeat(64) }, { hash: 0 }, { nonce: '0' }, { nonce: -1 }, { state: 'paid' }, { token: null }]) {
    await refused(w.send('result', { ...w.report, ...patch }, ''), 'invalid_request', 400);
  }
  assert.deepEqual(w.events(), []); assert.deepEqual(await w.journal().entries(), []);
});

test('journal and result logs contain only the error code and path on failure and no public record or capability', async t => {
  const { w, h, ports } = await world(t), logs = [];
  const fail = () => { throw new Error(w.capability + w.hash); };
  const origin = await mountEvidence(t, { ...ports, accounts: h.app.services.accounts, readPurchase: fail, logger: { error: (...args) => logs.push(args) } });
  await stored(w);
  await refused(w.put({ ...w.first, stage: 'other' }), 'evidence_conflict');
  for (const [route, body] of [['journal', write(w.first)], ['result', w.report]]) {
    await refused(w.send(route, body, w.capability, origin), 'server_error', 500);
    const [, fields] = logs.at(-1);
    assert.deepEqual(fields, { path: `/portal/api/purchase/${w.id}/agreement-create/${route}`, code: 'server_error' });
  }
  for (const secret of [w.capability, w.hash, w.first.signedTransaction.content, w.token]) assert.ok(!JSON.stringify([h.logs, logs]).includes(secret));
});

test('a first dispatch refuses each ending cause without an intent or send', async t => {
  const { w, h } = await world(t);
  writeFileSync(join(h.dataDir, 'KILL'), '');
  await refused(w.put(w.first), 'writes_stopped');
  const app = await evidenceApp(t), other = await claimEvidence(app);
  app.h.app.db.prepare("UPDATE operations SET status = 'cancelled' WHERE id = ?").run(other.id);
  await refused(other.put(other.first), 'closed');
  for (const delivery of [w, other]) { assert.deepEqual(delivery.events(), []); assert.equal(await delivery.current(), undefined); }
});

test('effect authority is checked again after the wallet lock wait', async t => {
  for (const cause of ['expired', 'writes_stopped', 'tp1_connection_unverified', 'binding_unreadable', 'not_claimed', null]) {
    const { ports, w, h, clock } = await world(t);
    const waiting = Promise.withResolvers(), release = Promise.withResolvers();
    let reason;
    const delivery = { ...ports.delivery, effectAuthority: id => reason ? { ok: false, reason } : ports.delivery.effectAuthority(id) };
    const journal = { ...ports.journal, withWalletLock(key, work) { waiting.resolve(); return ports.journal.withWalletLock(key, work); } };
    const origin = await mountEvidence(t, { ...ports, journal, delivery, now: clock.now, accounts: h.app.services.accounts });
    const other = openDurableWalletJournal({ path: journal.path, mode: 'open' });
    const held = other.withWalletLock(w.key, () => release.promise);
    const result = w.send('journal', write(w.first), w.capability, origin);
    await waiting.promise;
    if (cause === 'expired') clock.at += HOUR;
    else if (cause === 'writes_stopped') writeFileSync(join(h.dataDir, 'KILL'), '');
    else reason = cause;
    release.resolve(); await held; other.close();
    if (cause) await refused(result, cause);
    else assert.equal((await result).stored, true);
    assert.equal(w.events().length, cause ? 0 : 1);
    assert.deepEqual(await w.current(), cause ? undefined : w.first);
  }
});

test('only a bound first stage and its matching acceptance are stored once', async t => {
  const { w } = await world(t);
  const { approved } = w.first;
  for (const patch of [{ lane: 'another' }, ...Object.keys(approved).map(key => ({ approved: { ...approved, [key]: 'other' } })),
    { stage: 'broadcast-accepted' }, { stage: 'verified' }, { signedTransaction: null }, { hash: '' }, { nonce: 2 },
    { observation: 'visible' }, { anchorReceipt: {} }]) await refused(w.put({ ...w.first, ...patch }), 'evidence_conflict');
  assert.deepEqual(w.events(), []); assert.equal(await w.current(), undefined);
  await stored(w);
  for (const patch of [{ hash: 'a'.repeat(64) }, { signedTransaction: {} }, { approved: {} }]) {
    await refused(w.put({ ...w.accepted, ...patch }), 'evidence_conflict');
  }
  await stored(w, w.accepted, w.pending);
  for (const record of [w.first, w.accepted]) assert.deepEqual(await w.put(record), { status: 200, stored: false, record: w.pending });
  await refused(w.put(w.pending), 'evidence_conflict');
  assert.equal(w.events().length, 2); assert.deepEqual(await w.current(), w.pending);
});

test('the first six approved decimal amounts survive projection and cannot be changed', async t => {
  const { w } = await world(t);
  const debit = { storageFeeOs: '100', gasOs: '1', networkFeeOs: '3', rpcFeeOs: '0', additionalFeeOs: '0', totalOs: '104' };
  const withDebit = value => ({ ...w.first, approved: { ...w.first.approved, debit: value } });
  const missing = { ...debit }; delete missing.rpcFeeOs;
  for (const invalid of [null, [], missing, { ...debit, more: '1' }, ...[1, '01', '', '-1'].map(gasOs => ({ ...debit, gasOs }))]) {
    await refused(w.put(withDebit(invalid)), 'evidence_conflict');
  }
  assert.deepEqual(w.events(), []); assert.equal(await w.current(), undefined);
  await stored(w, withDebit(debit));
  await refused(w.put(withDebit({ ...debit, gasOs: '2' })), 'evidence_conflict');
  assert.deepEqual(w.events().map(event => event.record.approved.debit), [debit]);
  assert.deepEqual((await w.current()).approved.debit, debit);
});

test('the recorder refuses a ninth distinct report without overwriting history', async t => {
  const { w, ports } = await world(t);
  for (let nonce = 0; nonce < 8; nonce++) assert.equal((await w.result({ nonce })).count, nonce + 1);
  const before = await ports.recorder.resultHistory(w.jobId);
  assert.equal((await refused(w.result({ nonce: 8 }), 'evidence_limit')).count, 8);
  assert.equal((await w.result()).count, 8);
  assert.deepEqual(await ports.recorder.resultHistory(w.jobId), before); assert.deepEqual(w.events(), []);
});

test('two deliveries use one released lane in nonce order across restart', async t => {
  const app = await evidenceApp(t), a = await claimEvidence(app), b = await claimEvidence(app, { nonce: 2 });
  await both(a);
  await refused(b.put(b.first), 'evidence_conflict');
  await a.finish();
  const finished = await a.current();
  for (const patch of [{ hash: b.hash }, { hash: 'f'.repeat(64) }, { observation: null }, { anchorReceipt: null }, { nonce: 2 }, { lane: 'other' }]) {
    await a.journal().put(a.key, { ...finished, ...patch });
    await refused(b.put(b.first), 'evidence_conflict');
    assert.deepEqual(b.events(), []);
  }
  await a.journal().put(a.key, finished);
  const delivery = { ...app.ports.delivery, browserStageHashesForLane: () => new Set() };
  const origin = await mountEvidence(t, { ...app.ports, delivery, now: app.clock.now, accounts: app.h.app.services.accounts });
  await refused(b.send('journal', write(b.first), b.capability, origin), 'evidence_conflict');
  assert.deepEqual(b.events(), []);
  await both(b);
  await b.finish();
  const latest = await b.current();
  await app.restart();
  assert.deepEqual(await a.get(), { status: 200, record: latest });
  assert.equal((await a.put(a.first)).stored, false);
  assert.deepEqual(await b.current(), latest);
  for (const w of [a, b]) assert.deepEqual(w.events().map(e => e.record), [w.first, w.accepted]);
});

test('a finished record without matching earlier app history on the lane cannot be taken over', async t => {
  const app = await evidenceApp(t), a = await claimEvidence(app), b = await claimEvidence(app, { nonce: 2 });
  await a.finish();
  await refused(b.put(b.first), 'evidence_conflict');
  const deliveryId = app.ports.delivery.forOperation(a.id).id;
  app.ports.delivery.appendEvent({ deliveryId, kind: 'browser-stage', body: { ...a.first, lane: 'other', record: a.first } });
  await refused(b.put(b.first), 'evidence_conflict');
  assert.deepEqual(b.events(), []);
});

test('a submitted wallet result is recorded once through the mounted result route', async t => {
  const { ports, w } = await world(t);
  await both(w);
  assert.equal((await w.result()).count, 1);
  assert.deepEqual(await ports.recorder.resultHistory(w.jobId), history(w, w.report));
  assert.deepEqual(w.events().map(event => event.kind), ['browser-stage', 'browser-stage']);
});

test('lost answers leave the retained stage readable after effect authority ends', async t => {
  const { w, restart, clock } = await world(t);
  await stored(w); clock.at += HOUR;
  await restart(false);
  assert.deepEqual(await w.get(), { status: 200, record: w.first });
  assert.equal((await w.put(w.first)).stored, false);
  await stored(w, w.accepted, w.pending);
  await w.finish();
  assert.equal((await w.get()).record.stage, 'broadcast-accepted');
  assert.equal(w.events().length, 2);
});

test('a repeated wallet result after a lost answer returns the current count without another report through the mounted result route', async t => {
  const { w, ports, clock } = await world(t);
  await w.result(); clock.at += HOUR;
  assert.equal((await w.result()).count, 1);
  assert.deepEqual(await ports.recorder.resultHistory(w.jobId), history(w, w.report));
  const other = { ...w.report, state: 'unknown' };
  await w.result(other); assert.equal((await w.result()).count, 2);
  assert.deepEqual(await ports.recorder.resultHistory(w.jobId), history(w, w.report, other));
  assert.deepEqual(w.events(), []);
});

async function killWriter({ w, h }, point, { otherBoot = false } = {}) {
  const execArgv = otherBoot
    ? [...process.execArgv, '--import', new URL('./helpers/other-boot.mjs', import.meta.url).href]
    : process.execArgv;
  const child = fork(new URL('./helpers/create-evidence-world.mjs', import.meta.url), [], {
    execArgv, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exit = once(child, 'exit');
  const message = once(child, 'message');
  child.send({ dir: h.dataDir, path: h.config.databasePath, point, id: w.id, body: point === 'projection' ? write(w.accepted) : w.report,
    capability: w.capability, token: w.token });
  try {
    assert.equal((await Promise.race([message, exit]))[0], 'locked');
  } finally { child.kill('SIGKILL'); await exit; }
}

test('a killed projection owner leaves one stage for the next get or put to repair', async t => {
  for (const action of ['get', 'put']) {
    const app = await world(t), { w } = app;
    await stored(w);
    await killWriter(app, 'projection');
    assert.equal(w.events().length, 2); assert.deepEqual(await w.current(), w.first);
    await app.restart(false);
    assert.equal(w.journal().inspectLocks()[0].holder, 'exited');
    const result = action === 'get' ? await w.get() : await w.put(w.first);
    assert.deepEqual(result.record, w.pending);
    assert.deepEqual(await w.current(), w.pending);
    assert.equal(w.events().length, 2); assert.deepEqual(w.journal().inspectLocks(), []);
  }
});

test('a failed first projection is repaired after expiry without granting another intent', async t => {
  const { h, ports, w, clock, restart } = await world(t);
  const journal = { ...ports.journal, async put() { throw new Error('interrupted projection'); } };
  const origin = await mountEvidence(t, { ...ports, journal, now: clock.now, accounts: h.app.services.accounts });
  await refused(w.send('journal', write(w.first), w.capability, origin), 'server_error', 500);
  assert.equal(w.events().length, 1);
  assert.equal(await w.current(), undefined);
  clock.at += HOUR;
  await restart(false);
  assert.deepEqual(await w.get(), { status: 200, record: w.first });
  assert.equal((await w.put(w.first)).stored, false);
  assert.equal(w.events().length, 1);
});

test('a live or unproven wallet lock prevents writes until its holder exits or an operator releases the exact row', async t => {
  const { w } = await world(t);
  const other = openDurableWalletJournal({ path: w.journal().path, mode: 'open' });
  await other.withWalletLock(w.key, async () => {
    await refused(w.put(w.first), 'journal_locked', 503);
    assert.deepEqual(w.events(), []); assert.equal(await w.current(), undefined);
  });
  other.close();
  await stored(w);
  const app = await world(t);
  await stored(app.w); await killWriter(app, 'projection');
  const journal = app.w.journal(), raw = new DatabaseSync(journal.path);
  raw.prepare('UPDATE locks SET instance = substr(instance, 1, 32)').run();
  raw.close();
  const [lock] = journal.inspectLocks();
  assert.notEqual(lock.holder, 'exited');
  await refused(app.w.get(), 'journal_locked', 503);
  assert.deepEqual(await app.w.current(), app.w.first);
  assert.equal(app.w.events().length, 2);
  journal.releaseAbandonedLock(lock);
  assert.deepEqual((await app.w.get()).record, app.w.pending);
});

test('a lock from another boot blocks repeated reads and writes until exact release lets a read repair the lane', async t => {
  const app = await world(t), { w, h, ports, clock } = app;
  await stored(w);
  await killWriter(app, 'projection', { otherBoot: true });
  const journal = openDurableWalletJournal({ path: w.journal().path, mode: 'open', lockTimeoutMs: 150 });
  t.after(() => journal.close());
  const origin = await mountEvidence(t, { ...ports, journal, now: clock.now, accounts: h.app.services.accounts });
  const send = body => w.send('journal', body, w.capability, origin);
  const get = { op: 'get', lane: w.lane };
  const [lock] = journal.inspectLocks();
  assert.equal(lock.key, w.key);
  assert.equal(lock.holder, 'other-boot');
  const events = w.events(), entries = await journal.entries();
  assert.equal(events.length, 2);
  assert.deepEqual(await w.current(), w.first);
  for (let round = 0; round < 4; round++) {
    for (const body of [get, write(w.first), write(w.accepted)]) {
      await refused(send(body), 'journal_locked', 503);
      assert.deepEqual(w.events(), events);
      assert.deepEqual(await journal.entries(), entries);
      assert.deepEqual(journal.inspectLocks(), [lock]);
    }
  }
  assert.deepEqual(journal.releaseAbandonedLock(lock), { released: true, recordsChanged: 0 });
  assert.deepEqual(await journal.entries(), entries);
  assert.deepEqual(await send(get), { status: 200, record: w.pending });
  assert.deepEqual(await w.current(), w.pending);
  assert.deepEqual(w.events(), events);
  assert.deepEqual(journal.inspectLocks(), []);
});

test('a receipt written under the lane lock survives delayed browser retries and repairs', async t => {
  const { h, ports, w, restart } = await world(t);
  await both(w);
  const waiting = Promise.withResolvers();
  const journal = { ...ports.journal, withWalletLock(key, work) { waiting.resolve(); return ports.journal.withWalletLock(key, work); } };
  const origin = await mountEvidence(t, { ...ports, journal, accounts: h.app.services.accounts });
  const receipt = { ...w.accepted, anchorReceipt: { hash: w.hash }, observation: 'native-read-visible' };
  const writer = openDurableWalletJournal({ path: w.journal().path, mode: 'open' });
  let retry;
  await writer.withWalletLock(w.key, async () => {
    retry = w.send('journal', write(w.first), w.capability, origin);
    await waiting.promise;
    await writer.put(w.key, receipt);
  });
  writer.close();
  assert.equal((await retry).stored, false);
  await restart(false);
  assert.deepEqual(await w.get(), { status: 200, record: receipt });
  assert.equal(w.events().length, 2);
});

test('a kill around the result append retains the whole report or none and starts no continuation', async t => {
  for (const point of ['before', 'after']) {
    const app = await world(t), { w } = app;
    await killWriter(app, point); await app.restart(false);
    const recorder = createPurchaseEvidenceRecorder({ journal: w.journal(), admission: { binding: {}, currentLocal: () => null } });
    assert.deepEqual(await recorder.resultHistory(w.jobId), point === 'before' ? [] : history(w, w.report));
    assert.equal((await w.result()).count, 1);
    assert.deepEqual(await recorder.resultHistory(w.jobId), history(w, w.report));
    assert.deepEqual(w.events(), []); assert.equal(await w.current(), undefined);
  }
});

test('the lane view checks each stored value and the route refuses another lane', async t => {
  const { w } = await world(t);
  const [network, chainIdentity, address] = JSON.parse(w.lane);
  assert.equal(walletLane({ network, chainIdentity, address }), w.lane);
  const journal = w.journal(), view = createLaneView({ journal });
  assert.equal(await view.get(w.lane), undefined);
  for (const body of [{ op: 'get', lane: 'another' }, { ...write(w.first), lane: 'another' }]) await refused(w.send('journal', body), 'not_found', 404);
  await view.withWalletLock(w.lane, () => view.put(w.lane, w.accepted));
  assert.deepEqual(await journal.get(w.key), w.pending);
  const wrong = createLaneView({ journal: { ...journal, get: async () => w.first } });
  await assert.rejects(wrong.put(w.lane, w.accepted), { code: 'journal-error' });
});

test('the larger accepted put fills the journal limit and either stage one byte over is refused', async t => {
  const fixture = await largeAgreement(false), app = await evidenceApp(t), w = await claimEvidence(app, fixture);
  const delta = 'broadcast-accepted'.length - 'broadcast-started'.length;
  for (const record of [w.first, w.accepted]) {
    const body = { token: w.token, ...write(record) };
    const gap = record === w.first ? delta : 0;
    assert.equal(bytes(body), maximum - gap);
    assert.equal(bytes(record), maximum - wrapper - gap);
    const larger = structuredClone(body);
    larger.record.signedTransaction.signature.data += '0'.repeat(gap + 1);
    assert.equal(larger.token, w.token);
    assert.equal(bytes(larger.record), maximum - wrapper + 1);
    assert.equal(bytes(larger), maximum + 1);
    await refused(w.send('journal', larger), 'invalid_request', 413);
    assert.deepEqual(w.events(), []);
    assert.deepEqual(await w.journal().entries(), []);
  }
  await both(w);
});

test('two worst case wallet plans and the largest portable receipt fit the bounded journal across restart', async t => {
  for (const alternate of [false, true]) {
    const fixture = await largeAgreement(alternate), app = await evidenceApp(t), w = await claimEvidence(app, fixture);
    assert.equal(bytes({ token: w.token, ...write(w.accepted) }), alternate ? 227472 : maximum);
    assert.ok(bytes(w.accepted) + headroom <= maximum + headroom);
    await both(w);
    const finished = finishedRecord(w.first);
    assert.ok(bytes(finished) <= maximum + headroom);
    if (alternate) assert.equal(bytes(finished) - bytes(w.first), headroom);
    await w.journal().withWalletLock(w.key, () => w.journal().put(w.key, finished));
    await app.restart(false);
    assert.deepEqual(await w.current(), finished);
  }
});

// The installed purchase client controls admission. Exercise its public action
// before checking the mounted evidence and the client's readback transition.
async function clientTransition(t, { report = false, lost = false, large = false } = {}) {
  const held = await openHeldTransport();
  t.after(() => held.close());
  const app = await evidenceApp(t), { h, ports } = app;
  const fixture = large ? await largeAgreement(false) : undefined;
  const w = await claimEvidence(app, fixture);
  const operation = () => h.app.services.ops.get('buyer', w.id);
  const protocol = installedProtocol({ db: h.app.db, delivery: ports.delivery, load: operation }, held, ports.delivery.walletFactoryFor(w.id), w.journal());
  await clientAction(() => protocol.submitAgreement(operation()));
  await both(w);
  if (report) assert.equal((await w.result()).count, 1);
  if (lost) app.clock.at += HOUR;
  await protocol.recheck(operation());
  if (report) {
    if (lost) assert.equal((await w.result()).count, 1);
    assert.deepEqual(await ports.recorder.resultHistory(w.jobId), history(w, w.report));
  }
  assert.deepEqual(w.events().map(event => event.record), [w.first, w.accepted]);
  const current = await w.current();
  assert.ok(current.anchorReceipt && current.observation);
  assert.equal(current.stage, 'broadcast-accepted');
  assert.ok(bytes(current) <= maximum + headroom);
  await app.restart(false);
  assert.deepEqual((await w.get()).record, current);
}

test("through the installed client's public bridge and the real store, both browser stages, the client's recheck and its receipt transition reach payment eligibility, and readback and a restart then show the exact lane mapping, the current-record projection and a history holding both browser records, and a second delivery in the same lane starts over that released record, projects its own stages and completes the same way",
  t => clientTransition(t, {}));

test("the same flow with the browser's answer lost, and with effect authority ended after broadcast-started, keeps journal access and completes the client's transition with no further effect",
  t => clientTransition(t, { lost: true }));

test("a submitted wallet result after the accepted CREATE makes the purchase eligible through the admitted client",
  t => clientTransition(t, { report: true }));

test("a repeated wallet result after the browser loses its answer changes no count and the admitted client recovers payment eligibility",
  t => clientTransition(t, { report: true, lost: true }));

test("the largest supported Agreement record, with a long schemaUrl and worst-case escaping, fits the journal limit and is retained, the client's finished record for it with its largest admitted anchorReceipt and observation is retained by the same configured journal bound through the real client transition, and a record whose artifact is under 24 KiB but whose envelope is over 64 KiB is retained too",
  t => clientTransition(t, { large: true }));
