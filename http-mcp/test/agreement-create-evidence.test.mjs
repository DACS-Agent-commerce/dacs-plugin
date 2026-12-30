import { supportsRetired } from './helpers/fetched-guidance.mjs';
import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { fork } from 'node:child_process';
import { join } from 'node:path';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { canonicalize } from '@kynesyslabs/dacs';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { createPurchaseEvidenceRecorder } from '@kynesyslabs/dacs-client/purchase/evidence-recorder';
import './helpers/lift-purchase-hold.mjs';

// These cases look behind the purchase hold; purchase-hold.test.mjs covers the hold itself.
const { opsHealth } = await import('../src/ops/health.mjs');
const { createLaneView, walletLane } = await import('../src/portal/agreement-create-lane.mjs');
const { AGREEMENT_CREATE_JOURNAL_MAX_BYTES: maximum, AGREEMENT_CREATE_FINISH_HEADROOM_BYTES: headroom,
  AGREEMENT_CREATE_JOURNAL_WRAPPER_BYTES: wrapper, AGREEMENT_CREATE_RESULT_MAX_BYTES: resultLimit } = await import('../public/portal/agreement-create-limits.mjs');
const { spentProof } = await import('./helpers/spent-proof.mjs');
const { BARE_HASH_FORM, party, signedAgreement, signingNode, issueCreate, seedNeverSigned, retireSpy, claimEvidence, evidenceApp, mountEvidence, openStopGuard, largeAgreement, wideSignedEnvelope, finishedRecord } = await import('./helpers/create-evidence-world.mjs');
const { createAgreementCreateEvidenceRouter } = await import('../src/portal/agreement-create-evidence.mjs');
const { deliveryWorld, serveDelivery, MISORDERED_HISTORIES, SIGNED_HASH, openedHistory, signedHistory, startedHistory, hashOf, composedProtocol, installedBridge, recordWalletCalls } = await import('./helpers/create-delivery-world.mjs');
const { SECOND_JOB, payableFlow } = await import('./helpers/service-flows.mjs');
const { HOUR, bridgeReads, openHeldTransport } = await import('./helpers/relay-world.mjs');
const { clientAction } = await import('./helpers/switch-on-world.mjs');
const { TEST_FEE_LIMIT } = await import('./helpers/fee-limits.mjs');
const { recordCreateSigning } = await import('./fixtures/purchase-record.mjs');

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

test('the evidence router is built only with a stop guard that checks and records a pause', async t => {
  const { ports, h } = await evidenceApp(t);
  const options = { ...ports, accounts: h.app.services.accounts };
  for (const stopGuard of [undefined, null, {}, { afterAuthorization() {} }, { commitObservation() {} }]) {
    assert.throws(() => createAgreementCreateEvidenceRouter({ ...options, stopGuard }), { name: 'TypeError', message: 'the evidence router requires a stop guard' });
  }
  assert.throws(() => createAgreementCreateEvidenceRouter(options), { name: 'TypeError', message: 'the evidence router requires a stop guard' });
  assert.equal(typeof createAgreementCreateEvidenceRouter({ ...options, stopGuard: openStopGuard() }), 'function');
});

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

for (const stage of ['read', 'unlock']) {
  test(`a journal get refuses without repair after unlink during ${stage}`, async t => {
    const { h, w, ports } = await world(t);
    await stored(w);
    const unlink = () => h.app.db.prepare('DELETE FROM wallets WHERE address = ?').run(w.address);
    let writes = 0;
    const journal = { ...ports.journal,
      async get(key) {
        if (stage === 'read' && !writes) { unlink(); return undefined; }
        return ports.journal.get(key);
      },
      async put() { writes++; },
      async withWalletLock(key, work) {
        const result = await ports.journal.withWalletLock(key, work);
        if (stage === 'unlock') unlink();
        return result;
      },
    };
    const origin = await mountEvidence(t, { ...ports, journal, accounts: h.app.services.accounts });
    const answer = await w.send('journal', { op: 'get', lane: w.lane }, w.capability, origin);
    assert.deepEqual(answer, { status: 404, error: 'not_found', message: 'not_found' });
    assert.equal(writes, 0);
  });
}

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
  const message = w.capability + w.hash;
  const fail = () => { throw new Error(message); };
  const origin = await mountEvidence(t, { ...ports, accounts: h.app.services.accounts, readPurchase: fail, logger: { error: (...args) => logs.push(args) } });
  await stored(w);
  await refused(w.put({ ...w.first, stage: 'other' }), 'evidence_conflict');
  const setupLogs = [...h.logs];
  for (const [route, body] of [['journal', write(w.first)], ['result', w.report]]) {
    await refused(w.send(route, body, w.capability, origin), 'server_error', 500);
  }
  assert.deepEqual(logs, ['journal', 'result'].map(route => ['agreement_create_error',
    { path: `/portal/api/purchase/:id/agreement-create/${route}`, code: 'server_error' }]));
  assert.deepEqual(h.logs, setupLogs);
  for (const line of logs) assert.ok(!JSON.stringify(line).includes(w.id));
  for (const secret of [message, w.capability, w.hash, w.first.signedTransaction.content, w.token]) assert.ok(!JSON.stringify([h.logs, logs]).includes(secret));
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
    assert.equal(bytes({ token: w.token, ...write(w.accepted) }), alternate ? 227571 : maximum);
    assert.ok(bytes(w.accepted) + headroom <= maximum + headroom);
    await both(w);
    const finished = finishedRecord(w.first);
    assert.ok(bytes(finished) <= maximum + headroom);
    if (alternate) assert.equal(bytes(finished) - bytes(w.first), headroom);
    await w.journal().withWalletLock(w.key, () => w.journal().put(w.key, finished));
    await app.restart(false);
    assert.deepEqual(await w.current(), finished);
    assert.deepEqual((await w.get()).record, finished);
  }
});

// The installed bridge owns the CREATE handoff. Its receipt proves the write,
// while the native transport still has no issuance for this operation.
test('a signed wallet envelope over 64 KiB with an Agreement under 24 KiB survives both browser stages and restart', async t => {
  const fixture = await wideSignedEnvelope();
  const { request, record } = fixture;
  const signed = record.signedTransaction, artifact = request.transaction.content.data[1].data;
  assert.equal(bytes(artifact), 24575);
  assert.equal(bytes(request), 65535);
  assert.ok(bytes(signed) > 65536);
  assert.deepEqual(signed.content.data[1].data, artifact);
  const app = await evidenceApp(t), w = await claimEvidence(app, fixture);
  assert.ok(bytes({ token: w.token, ...write(w.accepted) }) <= maximum);
  await both(w);
  await app.restart(false);
  assert.deepEqual(w.events().map(event => event.record), [w.first, w.accepted]);
  const { record: retained } = await w.get();
  assert.deepEqual(retained, w.pending);
  assert.equal(hashOf(JSON.stringify(retained.signedTransaction.content)), signed.hash);
});

function readCreate(signed, url, call, missing) {
  const noTransaction = missing === 'program' || missing === 'transaction';
  if (!signed || noTransaction || call.data?.hash !== signed.hash) {
    const checkedThroughBlock = signed ? 8 : 7;
    if (call.message === 'getTxByHash') return { result: 404, response: null, require_reply: false, extra: { reason: 'not_found', checkedThroughBlock } };
    if (call.message === 'getTransactionStatus') return { result: 404, response: { state: 'unknown', checkedThroughBlock }, require_reply: false, extra: { reason: 'not_found' } };
  }
  if (!signed) return;
  const c = signed.content;
  const { data, metadata, programName, storageAddress } = c.data[1];
  if (missing === 'program' && url.pathname === '/storage-program/' + storageAddress) return { success: false, error: 'not found' };
  if (missing === 'result' && call.message === 'getTransactionStatus' && call.data.hash === signed.hash) return { result: 200, response: {
    state: 'included', blockNumber: 8, checkedThroughBlock: 8, resultCommittedInBlock: null } };
  if (url.pathname === '/storage-program/' + storageAddress) return { success: true, storageAddress, programName, owner: c.from,
    data, metadata, createdByTx: signed.hash, interactionTxs: [signed.hash] };
  if (call.extra === 'confirmTx') return { result: 200, response: { data: { valid: true, transaction: call.data, gas_operation: null, reference_block: 7 } } };
  if (call.extra === 'broadcastTx') return { result: 200, response: {} };
  if (call.message === 'getTransactionStatus' && call.data.hash === signed.hash) return { result: 200, response: { state: 'included', blockNumber: 8 } };
  if (call.message === 'getTxByHash' && call.data.hash === signed.hash) return { result: 200, response: { ...signed, blockNumber: 8, status: 'confirmed' } };
  if (call.message === 'getNetworkInfo') return { result: 200, response: { forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } } };
  if (call.message === 'getBlockByNumber' && call.data.blockNumber === 8) return { result: 200, response: {
    number: 8, status: 'confirmed', hash: 'b'.repeat(64), content: { timestamp: 1700000000, ordered_transactions: noTransaction || missing === 'block' ? [] : [signed.hash] },
    validation_data: { chainIdentity: c.chainIdentity } } };
}

// The bridge verifies the CREATE on chain. The transport reports only its own issuance.
async function visibleWithoutIssuance(held, input, signed, result) {
  assert.deepEqual([result.status, result.code], ['native-read-visible', undefined]);
  assert.deepEqual([result.plan.stage, result.plan.transactionHash, result.receipt.transactionRef.value], ['verified', signed.hash, signed.hash]);
  assert.deepEqual(result.artifact, input.artifact);
  assert.equal(result.finality, 'not-established');
  assert.equal(held.nodeRequests.some(({ body }) => JSON.parse(body)?.method === 'execute'), false);
  await assert.rejects(held.transport.binding({ phase: 'readback', address: signed.content.from, hash: signed.hash }), { code: 'not_issued' });
}

async function clientTransition(t, { report = false, lost = false, large = false, interrupt = false, issued = false, missing } = {}) {
  let signed, bridge, input;
  const app = await evidenceApp(t), { h, ports } = app;
  const held = await openHeldTransport({ readNode: (url, call) => readCreate(signed, url, call, missing) ?? bridgeReads(url, call), feeCeilingOs: '1'.padEnd(30, '0'), clock: app.clock });
  t.after(() => held.close());
  const calls = recordWalletCalls(ports.delivery);
  const buyer = party('buyer');
  const w = await claimEvidence(app, { address: buyer.address, async issue({ id, jobId }) {
    const artifact = { artifactType: 'Agreement', jobId };
    if (large) {
      artifact.schemaUrl = 'https://schema.invalid/';
      const room = 24576 - bytes(artifact);
      artifact.schemaUrl += '\\'.repeat(Math.floor(room / 2)) + 'x'.repeat(room % 2);
      assert.equal(bytes(artifact), 24576);
    }
    input = { writer: buyer.primaryClaim, artifactKind: 'Agreement', logicalAddress: 'dacs3:agreement:' + jobId, artifact };
    bridge = installedBridge(ports, held, id, h.app.services.clientJournal);
    const answer = await bridge.anchor(input, TEST_FEE_LIMIT.feeCeilingOs);
    assert.deepEqual([answer.status, answer.code], ['indeterminate', 'outcome_unknown']);
    const request = JSON.parse(Buffer.from(h.app.db.prepare('SELECT request_bytes FROM agreement_create_deliveries WHERE operation_id = ?').get(id).request_bytes).toString());
    // The projected journal stores canonical JSON. Sign that exact key order.
    const node = new (signingNode(buyer, 1, 7, content => JSON.parse(canonicalize(content))))();
    signed = await node.sign(request.transaction);
    assert.equal(hashOf(JSON.stringify(signed.content)), signed.hash);
    const lane = walletLane({ network: request.network, chainIdentity: signed.content.chainIdentity, address: buyer.address });
    return { lane, stage: 'broadcast-started', hash: signed.hash, nonce: 1, signatureDomain: BARE_HASH_FORM, signedTransaction: signed,
      approved: { ...request, nonce: 1, transaction: answer.plan.unsignedTransaction } };
  } });
  const operation = () => h.app.services.ops.get('buyer', w.id);
  const protocol = composedProtocol({ db: h.app.db, ops: h.app.services.ops, clock: app.clock }, held, ports.delivery.walletFactoryFor(w.id), w.journal());
  await assert.rejects(clientAction(() => protocol.submitAgreement(operation())), { code: 'dacs_protocol_unavailable' });
  const counts = () => [calls.length, h.app.db.prepare('SELECT count(*) AS n FROM operations').get().n,
    h.app.db.prepare('SELECT count(*) AS n FROM agreement_create_deliveries').get().n];
  assert.deepEqual(counts(), [1, 1, 1]);
  assert.deepEqual(ports.delivery.effectAuthority(w.id), { ok: true });
  if (interrupt) {
    await w.discardReply('journal', write(w.first));
    assert.deepEqual(w.events().map(event => event.record), [w.first]);
    app.clock.at += HOUR;
    assert.deepEqual(ports.delivery.effectAuthority(w.id), { ok: false, reason: 'expired' });
    assert.deepEqual(await w.get(), { status: 200, record: w.first });
    assert.deepEqual(await w.put(w.first), { status: 200, stored: false, record: w.first });
    await stored(w, w.accepted, w.pending);
  } else {
    await both(w);
  }
  if (report && lost) {
    await w.discardReply('result', w.report);
    assert.deepEqual(await ports.recorder.resultHistory(w.jobId), history(w, w.report));
  }
  if (report) assert.equal((await w.result()).count, 1);
  if (lost && !interrupt) app.clock.at += HOUR;
  if (lost) assert.deepEqual(ports.delivery.effectAuthority(w.id), { ok: false, reason: 'expired' });
  assert.equal(operation().status, 'agreement_pending');
  assert.deepEqual(counts(), [1, 1, 1]);
  await protocol.recheck(operation());
  const readback = await bridge.resume(input);
  if (missing) {
    const last = held.nodeRequests.at(-1);
    if (missing === 'program') assert.equal(new URL(last.url).pathname, '/storage-program/' + signed.content.to);
    else {
      const expected = { transaction: { message: 'getTxByHash', data: { hash: signed.hash } },
        result: { message: 'getTransactionStatus', data: { hash: signed.hash } }, block: { message: 'getBlockByNumber', data: { blockNumber: 8 } } };
      assert.deepEqual(JSON.parse(last.body), { method: 'nodeCall', params: [expected[missing]] });
    }
    for (const result of [readback, await bridge.anchor(input, TEST_FEE_LIMIT.feeCeilingOs)]) {
      assert.deepEqual([result.status, result.code, result.receipt], ['indeterminate', missing === 'block' ? 'invalid' : 'indeterminate', undefined]);
    }
    assert.deepEqual(await w.current(), w.pending);
    const jobId = '2'.padStart(26, '0');
    await assert.rejects(bridge.resume({ ...input, logicalAddress: 'dacs3:agreement:' + jobId, artifact: { ...input.artifact, jobId } }), { code: 'wallet-fenced' });
    assert.equal(held.nodeRequests.some(({ body }) => JSON.parse(body)?.method === 'execute'), false);
  } else await visibleWithoutIssuance(held, input, signed, readback);
  if (issued) {
    assert.equal((await issueCreate(held.transport, buyer, signed, app.clock)).writeProof.receipt.hash, signed.hash);
    for (let read = 0; read < 2; read++) {
      const again = await bridge.resume(input);
      assert.deepEqual([again.status, again.plan.stage, again.plan.transactionHash], ['native-read-visible', 'verified', signed.hash]);
      assert.deepEqual(again.artifact, input.artifact);
      const intent = await held.transport.journal.get('devnet/native-transfer/' + signed.hash);
      assert.deepEqual([intent.stage, intent.receipt.hash], ['observed', signed.hash]);
    }
    assert.equal(held.nodeRequests.filter(({ body }) => body?.includes('"confirmTx"')).length, 1);
    assert.equal(held.nodeRequests.filter(({ body }) => body?.includes('"broadcastTx"')).length, 1);
  }
  if (report) {
    if (lost) assert.equal((await w.result()).count, 1);
    assert.deepEqual(await ports.recorder.resultHistory(w.jobId), history(w, w.report));
  }
  assert.deepEqual(w.events().map(event => event.record), [w.first, w.accepted]);
  const current = await w.current();
  if (missing) assert.deepEqual(current, w.pending);
  else {
    assert.equal(current.observation, 'native-read-visible');
    assert.equal(current.anchorReceipt.transactionRef.value, signed.hash);
    assert.equal(current.stage, 'broadcast-accepted');
  }
  assert.equal(current.lane, w.lane);
  assert.equal(operation().status, 'agreement_pending');
  assert.ok(bytes(current) <= maximum + headroom);
  assert.deepEqual(counts(), [1, 1, 1]);
  assert.deepEqual(calls.map(c => [c.id, c.request.method]), [[w.id, 'sendTransaction']]);
  await app.restart(false);
  assert.deepEqual((await w.get()).record, current);
}

test("after both browser stages the bridge verifies and persists a native receipt and the transport reports not_issued",
  t => clientTransition(t, {}));

test("when the handoff expires after both browser stages, readback still works and no further wallet request is made",
  t => clientTransition(t, { lost: true }));

test('loss of the committed first put and report across expiry permits journal replay without a second effect',
  t => clientTransition(t, { report: true, lost: true, interrupt: true }));

test("a submitted wallet result and a verified receipt cannot stand in for transport issuance",
  t => clientTransition(t, { report: true }));

test("a repeated wallet result after a lost answer keeps one report and the transport reports not_issued",
  t => clientTransition(t, { report: true, lost: true }));

test("the installed bridge verifies the CREATE before and after transport issuance, with one wallet request, one delivery and one broadcast",
  t => clientTransition(t, { issued: true }));

test("after a lost and repeated wallet result and an expired handoff, the installed bridge still reads the issued CREATE back with no second effect",
  t => clientTransition(t, { report: true, lost: true, issued: true }));

test("the installed bridge retains a 24 KiB escaped Agreement and the verified receipt across restart",
  t => clientTransition(t, { large: true }));

// The installed purchase client controls admission. Exercise its public action
// before checking the mounted evidence and the client's readback transition.
// The buyer signed the Agreement, and the node holds the CREATE that the browser sent between its two records.
async function admittedTransition(t, { report = false, lost = false, large = false } = {}) {
  const fixture = large ? await largeAgreement(false) : undefined;
  const artifact = fixture?.request.transaction.content.data[1].data;
  const { app, counts, broadcasts, purchase } = await payableFlow(t, large ? bytes(artifact) : undefined, fixture?.wallet);
  const { h, ports } = app;
  // purchase calls the installed protocol's submitAgreement before returning its claimed CREATE.
  const bought = await purchase(fixture?.request.jobId ?? SECOND_JOB), { w } = bought;
  if (large) {
    assert.equal(w.address, fixture.address);
    assert.equal(w.jobId, fixture.request.jobId);
    assert.equal(bytes(fixture.request), 65536);
    assert.equal(bytes(fixture.record), maximum - wrapper - 1);
    // The wallet boundary fixture has no listing pin, deliverable or deadline. The purchase client
    // requires those terms and derives its own signed draft. Keep its exact signature and approval,
    // and fill the remaining journal space with escaped text outside the signed transaction.
    const room = bytes(fixture.record) - bytes({ ...w.first, testPadding: '' });
    const text = '"'.repeat(Math.floor(room / 2)) + 'x'.repeat(room % 2);
    for (const stage of [w.first, w.accepted, w.pending]) stage.testPadding = text;
    assert.equal(bytes({ token: w.token, ...write(w.first) }), maximum - 1);
    assert.equal(bytes({ token: w.token, ...write(w.accepted) }), maximum);
  }
  await bought.broadcast();
  if (report) assert.equal((await w.result()).count, 1);
  if (lost) app.clock.at += HOUR;
  assert.equal(h.app.services.ops.get('buyer', w.id).status, 'agreement_pending');
  if (large) {
    // The seller's commit request is too small for this Agreement, so the client reads the CREATE back and stops there.
    assert.equal(bytes(w.first.signedTransaction.content.data[1].data), 24576);
    await bought.recheck();
    assert.equal(bought.read().state.protocol.agreement.anchorReceipt.transactionRef.value, w.hash);
  } else await bought.becomesPayable();
  assert.deepEqual([counts(), broadcasts()], [[1, 1, 1], 1]);
  if (report) {
    if (lost) assert.equal((await w.result()).count, 1);
    assert.deepEqual(await ports.recorder.resultHistory(w.jobId), history(w, w.report));
  }
  assert.deepEqual(w.events().map(event => event.record), [w.first, w.accepted]);
  const current = await w.current();
  assert.equal(current.anchorReceipt.transactionRef.value, w.hash);
  assert.equal(current.observation, 'native-read-visible');
  assert.equal(current.stage, 'broadcast-accepted');
  if (large) {
    assert.deepEqual(current, { ...w.accepted, anchorReceipt: current.anchorReceipt, observation: 'native-read-visible' });
    assert.ok(bytes(current) > maximum);
  }
  assert.ok(bytes(current) <= maximum + headroom);
  await app.restart(false);
  assert.deepEqual(await w.current(), current);
  assert.deepEqual((await w.get()).record, current);
}

test("through the installed client's public bridge and the real store, both browser stages, the client's recheck and its receipt transition reach payment eligibility, and readback and a restart then show the exact lane mapping, the current-record projection and a history holding both browser records, and a second delivery in the same lane starts over that released record, projects its own stages and completes the same way",
  t => admittedTransition(t, {}));

test("the same flow with the browser's answer lost, and with effect authority ended after broadcast-started, keeps journal access and completes the client's transition with no further effect",
  t => admittedTransition(t, { lost: true }));

test("a submitted wallet result after the accepted CREATE makes the purchase eligible through the admitted client",
  t => admittedTransition(t, { report: true }));

test("a repeated wallet result after the browser loses its answer changes no count and the admitted client recovers payment eligibility",
  t => admittedTransition(t, { report: true, lost: true }));

test("the largest supported Agreement record, with a long schemaUrl and worst-case escaping, fits the journal limit and is retained, the client's finished record for it with its largest admitted anchorReceipt and observation is retained by the same configured journal bound through the real client transition, and a record whose artifact is under 24 KiB but whose envelope is over 64 KiB is retained too",
  t => admittedTransition(t, { large: true }));

const neverSigned = { token: 'purchase', hash: null, history: [] };
const signed = { ...neverSigned, hash: SIGNED_HASH, history: signedHistory };
// The whole proof for the saved request of the world that reads it.
const SPENT = 'spent';
const unavailable = { status: 'unavailable' };
const retirement = state => ({ status: 200, retirement: { state } });
const pendingRetirement = retirement('pending-retirement'), retired = retirement('retired');

async function retirementWorld(t, answers = [], options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'retirement-')), databasePath = join(dir, 'app.db');
  const path = join(dir, 'journal.db'), spy = answers && retireSpy(answers), jobId = options.jobId ?? '1'.repeat(26);
  let w = deliveryWorld({ path: databasePath, jobId }), journal = openDurableWalletJournal({ path, mode: 'create', ...options.journalOptions });
  // Health selects purchase ids and requires a creation event.
  const operationId = 'pur_' + 'a'.repeat(16);
  w.db.prepare('UPDATE operations SET id = ?').run(operationId);
  w.db.prepare(`INSERT INTO operation_events (operation_id, seq, at, type, data)
    SELECT id, 1, created_at, 'created', json_object('status', status) FROM operations`).run();
  const sign = t.mock.method(w.wallet, 'signHex'), seed = await seedNeverSigned({ ...w, operationId }, options);
  const initial = await journal.entries(), expectJournalUnchanged = options.expectJournalUnchanged ?? true;
  let post, origin, reads = 0, mints = 0;
  async function mount() {
    const relayAccess = { ...w.relayAccess, mint(input) { mints++; return w.relayAccess.mint(input); } };
    post = await serveDelivery(t, { ...w, relayAccess });
    const { delivery, accounts, purchases, clock } = w;
    const admit = delivery.admitJournal;
    delivery.admitJournal = input => { reads++; return admit(input); };
    const recorder = options.recorder === undefined
      ? createPurchaseEvidenceRecorder({ admission: { binding: {}, currentLocal: () => null }, journal })
      : typeof options.recorder === 'function' ? options.recorder(journal) : options.recorder;
    const routerJournal = options.routerJournal ? options.routerJournal(journal) : journal;
    origin = await mountEvidence(t, { delivery, accounts, journal: routerJournal, recorder, now: clock.now, readRequestProof: spy && (async id => { const answer = await spy(id); return answer === SPENT ? spentProof(w.db, id) : answer; }),
      readPurchase: (id, token) => token === seed.token ? { ...purchases.portalOperation(id, token), kind: 'purchase' } : null });
  }
  await mount();
  async function unchanged() {
    assert.equal(sign.mock.callCount(), 0);
    assert.equal(mints, 0);
    if (expectJournalUnchanged) assert.deepEqual(await journal.entries(), initial);
  }
  t.after(async () => {
    try { await unchanged(); } finally { journal.close(); w.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  async function send(action, body, header = seed.capability) {
    const response = await fetch(origin + '/portal/api/purchase/' + operationId + '/agreement-create/' + action, {
      method: 'POST', headers: header === null ? {} : { 'x-dacs-create-journal': header },
      body: typeof body === 'string' ? body : canonicalize(body) });
    return { status: response.status, ...await response.json() };
  }
  const { lane, planned: nonce, deliveryId } = seed;
  const { contentHash, envelopeHash, logicalAddress } = w.request;
  const record = { lane, nonce, hash: SIGNED_HASH, stage: 'broadcast-started', signedTransaction: { hash: SIGNED_HASH },
    approved: { contentHash, envelopeHash, logicalAddress, nonce } };
  return { ...seed, operationId, jobId, journalPath: path, spy, get reads() { return reads; }, get db() { return w.db; }, unchanged,
    retire: (body = neverSigned, header) => send('retire', body, header),
    result: (fields = {}) => send('result', { token: seed.token, hash: SIGNED_HASH, nonce, state: 'submitted', ...fields }),
    events: () => w.delivery.events(deliveryId).map(({ seq, kind, body }) => ({ seq, kind, body })),
    append: (kind, body) => w.delivery.appendEvent({ deliveryId, kind, body }),
    put: () => send('journal', { token: seed.token, ...write(record) }),
    get: () => send('journal', { token: seed.token, op: 'get', lane }),
    retainPass() {
      const start = { ...w.starts.issue(w.load(operationId), seed.wallet), recovery: true };
      w.delivery.appendPass({ operationId, start, hash: SIGNED_HASH, history: signedHistory, mintRelay() {} });
    },
    pass() {
      const start = { ...w.starts.issue(w.load(operationId), seed.wallet), recovery: true };
      w.starts.get = () => start;
      w.starts.current = () => start;
      return post('pass', { ...signed, start: start.id }, { id: operationId, journal: seed.capability });
    },
    view: async () => (await post('view', { token: seed.token }, { id: operationId })).body.delivery,
    health: () => opsHealth({ databasePath, now: w.clock.now() }).purchases.find(row => row.purchaseId === operationId).createRetirement,
    async restart(overrides = {}) {
      await unchanged();
      journal.close();
      w.close();
      w = deliveryWorld({ path: databasePath, seed: false, wallet: w.wallet, clock: w.clock, jobId });
      journal = openDurableWalletJournal({ path, mode: 'open', ...options.journalOptions });
      if ('recorder' in overrides) options = { ...options, recorder: overrides.recorder };
      await mount();
    } };
}

function expectedEvents(w, state, { hash, history } = neverSigned) {
  const events = [{ seq: 1, kind: 'retirement', body: { state: 'pending', lane: w.lane, nonce: w.planned, hash,
    historyDigest: hashOf(canonicalize(history)) } }];
  if (state === 'retired') events.push({ seq: 2, kind: 'retirement', body: { state, hash: null,
    proofs: { lane: { browserStages: 0 }, ...spentProof(w.db, w.operationId) } } });
  return events;
}

test('a never-dispatched CREATE is kept as a durable pending retirement, released only after the exact lane, absence and nonce proofs, retried without any signature, and a history with a possible dispatch is refused readback_only', async t => {
  const s = await retirementWorld(t, [SPENT]);
  // A hashed retirement belongs to a leased CREATE lane, which refuses retirement as readback-only.
  recordCreateSigning(s.db, s.operationId);
  for (let i = 0; i < 2; i++) {
    await refused(s.retire(signed), 'signed_relay_recovery_unavailable');
    assert.deepEqual(s.events(), []);
    assert.deepEqual(s.spy.calls, []);
  }
  for (const [answers, answer] of [[null, pendingRetirement], [[null], pendingRetirement], [[SPENT], retired]]) {
    const w = await retirementWorld(t, answers);
    assert.deepEqual(await w.retire(), answer);
    if (answers) assert.deepEqual(w.spy.calls, [w.operationId]);
    await refused(w.put(), 'evidence_conflict');
    assert.deepEqual(await w.get(), { status: 200, record: null });
    const pass = await w.pass();
    assert.deepEqual([pass.status, pass.body.error, pass.body.relayAccess], [409, answer === retired ? 'closed' : 'readback_only', undefined]);
    assert.deepEqual(w.events(), expectedEvents(w, answer.retirement.state));
  }
  const w = await retirementWorld(t);
  for (const stage of ['broadcast', 'confirm']) {
    await refused(w.retire({ ...signed, history: [...signedHistory, { seq: 2, kind: stage + '-started', stage, passId: 'approval' }] }), 'readback_only');
  }
  assert.deepEqual(w.events(), []);
  w.retainPass();
  // A retained pass carries a signature hash, which requires a leased CREATE lane and refuses retirement.
  await refused(w.retire({ ...signed, hash: 'ab'.repeat(32) }), 'signed_relay_recovery_unavailable');
  await refused(w.retire(), 'signed_relay_recovery_unavailable');
  assert.deepEqual(w.spy.calls, []);
  assert.equal(w.events().length, 1);
  for (const stage of ['broadcast-started', 'confirm-unknown', 'confirm-acknowledged', 'broadcast-accepted']) {
    const retained = await retirementWorld(t);
    // A browser stage exists only on a leased CREATE lane, which refuses retirement as readback-only.
    recordCreateSigning(retained.db, retained.operationId);
    retained.append('browser-stage', { hash: SIGNED_HASH, stage });
    await refused(retained.retire(), 'signed_relay_recovery_unavailable');
    await refused(retained.retire(signed), 'signed_relay_recovery_unavailable');
    assert.equal(retained.events().length, 1);
    assert.deepEqual(retained.spy.calls, []);
  }
});

async function assertLatest(w, answer) {
  const { state } = answer.retirement;
  assert.deepEqual(w.events(), expectedEvents(w, state));
  assert.equal(w.health(), state);
  assert.equal((await w.view()).retirement, state);
  await w.unchanged();
}

function heldRead() {
  const started = Promise.withResolvers(), answer = Promise.withResolvers();
  return { started: started.promise, resolve: answer.resolve,
    read: { then(resolve) { started.resolve(); resolve(answer.promise); } } };
}

test('a retire request after retirement answers retired from the stored event and appends nothing, whether its nonce proof holds, is unavailable or completes after another request retired the delivery', async t => {
  for (const retry of [SPENT, unavailable]) {
    const w = await retirementWorld(t, [SPENT, retry]);
    assert.deepEqual(await w.retire(), retired);
    await assertLatest(w, retired);
    assert.deepEqual(await w.retire(), retired);
    assert.deepEqual(await w.retire(signed), retired);
    await refused(w.retire({ ...signed, history: [{ ...signedHistory[0], seq: 2 }] }), 'history_invalid');
    assert.equal(w.spy.calls.length, 1);
    await assertLatest(w, retired);
  }
  for (const [first, second] of [[unavailable, SPENT], [SPENT, SPENT], [unavailable, unavailable]]) {
    const a = heldRead(), b = heldRead(), w = await retirementWorld(t, [a.read, b.read, unavailable]);
    const early = w.retire();
    await a.started;
    const late = w.retire();
    await b.started;
    b.resolve(second);
    const answer = second === unavailable ? pendingRetirement : retired;
    assert.deepEqual(await late, answer);
    a.resolve(first);
    assert.deepEqual(await early, answer);
    assert.equal(w.spy.calls.length, 2);
    await assertLatest(w, answer);
    assert.deepEqual(await w.retire(), answer);
    assert.equal(w.spy.calls.length, answer === retired ? 2 : 3);
    await assertLatest(w, answer);
  }
});

test('a retire request whose history opens with signing-started is saved as pending without a nonce read, and stays pending when it is sent again', async t => {
  for (const body of [{ ...neverSigned, history: startedHistory }, { ...signed, history: openedHistory }]) {
    // The nonce would prove the transaction absent, which only a request that never started signing may use.
    const w = await retirementWorld(t, [SPENT, SPENT]);
    if (body.hash !== null) {
      // A hashed retirement belongs to a leased CREATE lane, which refuses retirement as readback-only.
      recordCreateSigning(w.db, w.operationId);
      await refused(w.retire(body), 'signed_relay_recovery_unavailable');
      assert.deepEqual([w.spy.calls, w.events()], [[], []]);
      continue;
    }
    assert.deepEqual(await w.retire(body), pendingRetirement);
    assert.deepEqual(await w.retire(body), pendingRetirement);
    assert.deepEqual([w.spy.calls, w.events()], [[], expectedEvents(w, 'pending', body)]);
    assert.deepEqual([w.health(), (await w.view()).retirement], ['pending-retirement', 'pending-retirement']);
  }
  const w = await retirementWorld(t, [SPENT]);
  for (const history of MISORDERED_HISTORIES) await refused(w.retire({ ...signed, history }), 'history_invalid');
  await refused(w.retire({ ...neverSigned, history: openedHistory }), 'invalid_request', 400);
  assert.deepEqual([w.spy.calls, w.events()], [[], []]);
});

test('an earlier retirement note that names a signature or non-empty history blocks a nonce proof and refuses readback_only, also during a read', async t => {
  for (const body of [{ ...neverSigned, history: startedHistory }, signed, { ...signed, history: openedHistory }]) {
    const w = await retirementWorld(t, [SPENT]);
    if (body.hash !== null) {
      // A hashed retirement belongs to a leased CREATE lane, which refuses retirement as readback-only.
      // The injected spy does not check unsignedRequest, so the hashless retry calls it before delivery.retire refuses.
      recordCreateSigning(w.db, w.operationId);
      await refused(w.retire(body), 'signed_relay_recovery_unavailable');
      await refused(w.retire(), 'signed_relay_recovery_unavailable');
      assert.deepEqual([w.spy.calls, w.events()], [[w.operationId], []]);
      continue;
    }
    assert.deepEqual(await w.retire(body), pendingRetirement);
    await refused(w.retire(), 'readback_only');
    assert.deepEqual([w.spy.calls, w.events()], [[], expectedEvents(w, 'pending', body)]);
    assert.deepEqual([w.health(), (await w.view()).retirement], ['pending-retirement', 'pending-retirement']);
  }
  for (const body of [{ ...neverSigned, history: startedHistory }, { ...signed, history: openedHistory }]) {
    const read = heldRead(), w = await retirementWorld(t, [read.read]);
    const empty = w.retire();
    await Promise.race([read.started, empty]);
    if (body.hash !== null) {
      // A hashed retirement belongs to a leased CREATE lane, which refuses retirement as readback-only.
      recordCreateSigning(w.db, w.operationId);
      await refused(w.retire(body), 'signed_relay_recovery_unavailable');
      read.resolve(SPENT);
      await refused(empty, 'signed_relay_recovery_unavailable');
      assert.deepEqual(w.events(), []);
      continue;
    }
    assert.deepEqual(await w.retire(body), pendingRetirement);
    read.resolve(SPENT);
    await refused(empty, 'readback_only');
    assert.deepEqual(w.events(), expectedEvents(w, 'pending', body));
  }
});

test('a retire request with a malformed history, a null hash beside a history, an unusable retained request or the wrong authority is refused before any nonce read or write', async t => {
  const w = await retirementWorld(t, [SPENT]);
  const held = { kind: 'signed-held', stage: 'dispatch', passId: 'approval' };
  const entry = signedHistory[0];
  for (const history of [[{ ...entry, seq: 2 }], [{ ...entry, kind: 'other' }], [{ ...held, seq: 1 }, { ...entry, seq: 2 }],
    [entry, ...Array.from({ length: 64 }, (_, index) => ({ ...held, seq: index + 2 }))]]) {
    await refused(w.retire({ ...signed, history }), 'history_invalid');
  }
  for (const body of [{ ...signed, hash: null }, { ...neverSigned, extra: true }, ' ' + canonicalize(neverSigned),
    { ...signed, hash: 'a'.repeat(63) }, { ...neverSigned, token: null }, { ...signed, history: {} }, { token: 'purchase', hash: null }]) {
    await refused(w.retire(body), 'invalid_request', 400);
  }
  await refused(w.retire({ ...neverSigned, token: 'wrong' }), 'not_found', 404);
  for (const header of [null, 'wrong']) await refused(w.retire(neverSigned, header), 'not_found', 404);
  const replace = w.db.prepare('UPDATE agreement_create_deliveries SET request_bytes = ?');
  const content = { chainIdentity: 'c1'.repeat(32), nonce: 7 };
  for (const invalid of [['exact request'], { ...content, nonce: -1 }, { ...content, nonce: '7' },
    { ...content, chainIdentity: 'AB'.repeat(32) }, { ...content, nonce: 1.5 }]) {
    replace.run(Buffer.from(canonicalize({ network: 'testnet', transaction: { content: invalid } })));
    await refused(w.retire(), 'evidence_conflict');
  }
  replace.run(Buffer.from(canonicalize({ network: '', transaction: { content } })));
  await refused(w.retire(), 'evidence_conflict');
  w.db.prepare("INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) SELECT 'other', auth_issuer, 'other', created_at FROM accounts LIMIT 1").run();
  w.db.exec("UPDATE wallets SET account_id = 'other'");
  await refused(w.retire(), 'not_found', 404);
  w.db.exec("UPDATE operations SET account_id = 'other'");
  await refused(w.retire(), 'not_found', 404);
  assert.deepEqual(w.spy.calls, []);
  assert.deepEqual(w.events(), []);
  await w.unchanged();
});

test("the purchase view reports a CREATE delivery's retirement as null, pending-retirement or retired from its latest retirement event, and keeps it after a restart", async t => {
  const w = await retirementWorld(t, [null, SPENT]);
  const delivery = await w.view();
  assert.deepEqual(Object.keys(delivery), ['id', 'state', 'feeCeilingOs', 'retirement', 'canProveUnused', 'canReleaseRetired']);
  assert.deepEqual(delivery, { id: w.deliveryId, state: 'claimed', ...TEST_FEE_LIMIT, retirement: null, canProveUnused: true, canReleaseRetired: supportsRetired });
  assert.deepEqual(await w.retire(), pendingRetirement);
  assert.equal((await w.view()).retirement, 'pending-retirement');
  assert.deepEqual(await w.retire(), retired);
  assert.equal((await w.view()).retirement, 'retired');
  await w.restart();
  assert.equal((await w.view()).retirement, 'retired');
});

test('the retire route accepts a 65,536-byte body and refuses a 65,537-byte body with 413 before any read or write', async t => {
  const w = await retirementWorld(t);
  const history = [...signedHistory, ...Array.from({ length: 63 }, (_, index) =>
    ({ seq: index + 2, kind: 'signed-held', stage: 'dispatch', passId: 'approval' }))];
  const body = { ...signed, history };
  history[1].passId += 'a'.repeat(65536 - bytes(body));
  assert.equal(bytes(body), 65536);
  const full = canonicalize(body);
  history[1].passId += 'a';
  await refused(w.retire(body), 'invalid_request', 413);
  await refused(w.retire(' '.repeat(70000)), 'invalid_request', 413);
  assert.equal(w.reads, 0);
  assert.deepEqual(w.events(), []);
  assert.deepEqual(await w.retire(full), pendingRetirement);
  assert.equal(w.events().length, 1);
  assert.equal(w.events()[0].body.state, 'pending');
  assert.deepEqual(w.spy.calls, []);
});

test("ops health reports the retire route's own events as pending-retirement and retired, and a malformed retirement event as malformed", async t => {
  const w = await retirementWorld(t, [unavailable, SPENT, unavailable]);
  assert.equal(w.health(), 'none');
  for (const answer of [pendingRetirement, retired, retired]) {
    assert.deepEqual(await w.retire(), answer);
    assert.equal(w.health(), answer.retirement.state);
  }
  const other = await retirementWorld(t);
  other.append('retirement', { state: 'retired', hash: null });
  assert.equal(other.health(), 'malformed');
});

test('a failed nonce read stays pending across restart and a later proof closes the delivery', async t => {
  const w = await retirementWorld(t, [new Error('read failed'), { nonce: { planned: 7, observed: 8 } }, unavailable, SPENT]);
  assert.deepEqual(await w.retire(), pendingRetirement);
  await w.restart();
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await w.retire(), pendingRetirement);
    assert.deepEqual(w.events(), expectedEvents(w, 'pending'));
  }
  assert.deepEqual(await w.retire(), retired);
  await assertLatest(w, retired);
});

async function interruptedInsert(t, state) {
  const w = await retirementWorld(t, [SPENT, SPENT]);
  w.db.exec(`CREATE TEMP TRIGGER interrupt_retirement BEFORE INSERT ON agreement_create_events
    WHEN json_extract(NEW.body, '$.state') = '${state}' BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
  await refused(w.retire(), 'server_error', 500);
  assert.deepEqual(w.events(), []);
  await w.restart();
  assert.deepEqual(w.events(), []);
  assert.deepEqual(await w.retire(), retired);
  assert.equal(w.spy.calls.length, 2);
  await assertLatest(w, retired);
}

test('an interrupted retirement before its first event leaves a fresh proof to read on restart', t => interruptedInsert(t, 'pending'));

test('a failure between pending and retired rolls back both events before restart', t => interruptedInsert(t, 'retired'));

test('a lost retirement response replays after restart without another nonce read or write', async t => {
  const w = await retirementWorld(t, [SPENT]);
  await w.retire();
  await w.restart();
  assert.deepEqual(w.events(), expectedEvents(w, 'retired'));
  assert.deepEqual(await w.retire(), retired);
  assert.equal(w.spy.calls.length, 1);
  await assertLatest(w, retired);
});

test('a dispatch recorded during the nonce read prevents retirement', async t => {
  const read = heldRead(), w = await retirementWorld(t, [read.read]);
  const response = w.retire();
  await Promise.race([read.started, response]);
  // A browser stage exists only on a leased CREATE lane, which refuses retirement as readback-only.
  recordCreateSigning(w.db, w.operationId);
  w.append('browser-stage', { stage: 'broadcast-started', hash: SIGNED_HASH });
  read.resolve(SPENT);
  await refused(response, 'signed_relay_recovery_unavailable');
  assert.deepEqual(w.events().map(event => event.kind), ['browser-stage']);
});

test('a retire request without a hash stays refused readback_only after a restart when an earlier retirement note named a hash or non-empty history', async t => {
  for (const body of [signed, { ...neverSigned, history: startedHistory }, { ...signed, history: openedHistory }]) {
    const w = await retirementWorld(t, [SPENT]);
    if (body.hash !== null) {
      // A hashed retirement belongs to a leased CREATE lane, which refuses retirement as readback-only.
      // The injected spy does not check unsignedRequest, so the hashless retry calls it before delivery.retire refuses.
      recordCreateSigning(w.db, w.operationId);
      await refused(w.retire(body), 'signed_relay_recovery_unavailable');
      await w.restart();
      await refused(w.retire(), 'signed_relay_recovery_unavailable');
      assert.deepEqual([w.spy.calls, w.events()], [[w.operationId], []]);
      continue;
    }
    assert.deepEqual(await w.retire(body), pendingRetirement);
    await w.restart();
    await refused(w.retire(), 'readback_only');
    assert.deepEqual([w.spy.calls, w.events()], [[], expectedEvents(w, 'pending', body)]);
    assert.deepEqual([w.health(), (await w.view()).retirement], ['pending-retirement', 'pending-retirement']);
  }
});

test('a stored wallet result with a hash refuses retirement readback_only before and after restart while readback and recheck keep working', async t => {
  const w = await retirementWorld(t, [SPENT], { expectJournalUnchanged: false });
  assert.deepEqual(await w.result(), { status: 200, recorded: true, count: 1 });
  for (const round of ['before', 'after']) {
    if (round === 'after') await w.restart();
    await refused(w.retire(), 'readback_only');
    await refused(w.retire(signed), 'readback_only');
    assert.deepEqual([w.spy.calls, w.events()], [[], []]);
    assert.deepEqual([w.health(), (await w.view()).retirement], ['none', null]);
    assert.deepEqual(await w.get(), { status: 200, record: null });
    assert.deepEqual(await w.result(), { status: 200, recorded: true, count: 1 });
  }
  const app = await evidenceApp(t), { h, ports } = app;
  const held = await openHeldTransport({ readNode: bridgeReads });
  t.after(() => held.close());
  const c = await claimEvidence(app);
  const operation = () => h.app.services.ops.get('buyer', c.id);
  const walletFactory = ports.delivery.walletFactoryFor(c.id);
  assert.deepEqual(await c.result(), { status: 200, recorded: true, count: 1 });
  for (const round of ['before', 'after']) {
    if (round === 'after') await app.restart(false);
    const protocol = composedProtocol({ db: h.app.db, ops: h.app.services.ops, clock: app.clock }, held, walletFactory, c.journal());
    await refused(c.send('retire', { hash: null, history: [] }), 'readback_only');
    await refused(c.send('retire', { hash: c.hash, history: signedHistory }), 'readback_only');
    assert.deepEqual(c.events(), []);
    assert.deepEqual(await c.get(), { status: 200, record: null });
    await protocol.recheck(operation());
    assert.equal(operation().status, 'agreement_pending');
  }
});

test('retirement refuses readback_only when a stored result has no hash, when no recorder is configured, or when the recorder is unreadable, before and after restart, while an ordinary close still retires', async t => {
  const jobId = '1'.repeat(26);
  const cases = [
    { recorder: { resultHistory: async () => [{ deliveryId: jobId, state: 'unknown', seq: 1, verified: false }] } },
    { recorder: { resultHistory: async () => [{ deliveryId: jobId, hash: null, state: 'unknown', seq: 1, verified: false }] } },
    { recorder: null },
    { recorder: { resultHistory: async () => { throw new Error('result history unreadable'); } } },
    { recorder: { resultHistory: async () => null } },
  ];
  for (const { recorder } of cases) {
    const w = await retirementWorld(t, [SPENT], { jobId, recorder });
    for (const round of ['before', 'after']) {
      if (round === 'after') await w.restart();
      await refused(w.retire(), 'readback_only');
      await refused(w.retire(signed), 'readback_only');
      assert.deepEqual([w.spy.calls, w.events()], [[], []]);
      assert.deepEqual([w.health(), (await w.view()).retirement], ['none', null]);
      assert.deepEqual(await w.get(), { status: 200, record: null });
    }
  }
  const ordinary = await retirementWorld(t, [SPENT]);
  assert.deepEqual(await ordinary.retire(), retired);
  await ordinary.restart();
  assert.deepEqual(await ordinary.retire(), retired);
  await assertLatest(ordinary, retired);
});

test('a wallet result recorded during the nonce read or under the result lock prevents retirement', async t => {
  const read = heldRead(), w = await retirementWorld(t, [read.read], { expectJournalUnchanged: false });
  const pending = w.retire();
  await Promise.race([read.started, pending]);
  assert.deepEqual(await w.result(), { status: 200, recorded: true, count: 1 });
  read.resolve(SPENT);
  await refused(pending, 'readback_only');
  assert.deepEqual(w.events(), []);

  const nonceCalled = Promise.withResolvers(), lockAsked = Promise.withResolvers();
  let nonceReadCalled = false, lockAskedFor = false;
  const lane = `purchase-evidence/${'1'.repeat(26)}`;
  const locked = await retirementWorld(t, [{ then(resolve) { nonceReadCalled = true; nonceCalled.resolve(); resolve(SPENT); } }], {
    expectJournalUnchanged: false,
    routerJournal: j => ({
      ...j,
      withWalletLock(key, work) {
        if (key === lane) { lockAskedFor = true; lockAsked.resolve(); }
        return j.withWalletLock(key, work);
      },
    }),
  });
  const other = openDurableWalletJournal({ path: locked.journalPath, mode: 'open' });
  const heldLock = Promise.withResolvers(), release = Promise.withResolvers();
  const writer = other.withWalletLock(lane, async () => {
    heldLock.resolve();
    await release.promise;
    await other.appendUnderLock(lane, `${lane}/result/1`,
      { kind: 'unverified-wallet-result', deliveryId: locked.jobId, hash: SIGNED_HASH, nonce: locked.planned, state: 'submitted', seq: 1 });
  });
  t.after(async () => { release.resolve(); await writer.catch(() => {}); other.close(); });
  await heldLock.promise;
  const response = locked.retire();
  await Promise.race([Promise.all([nonceCalled.promise, lockAsked.promise]), response]);
  release.resolve();
  await writer;
  assert.equal(nonceReadCalled, true);
  assert.equal(lockAskedFor, true);
  await refused(response, 'readback_only');
  assert.deepEqual(locked.events(), []);
});

test('retirement answers journal_locked and writes nothing when another holder keeps the result lock past its limit', async t => {
  const w = await retirementWorld(t, [SPENT], { journalOptions: { lockTimeoutMs: 80, pollMs: 10 } });
  const lane = `purchase-evidence/${w.jobId}`;
  const other = openDurableWalletJournal({ path: w.journalPath, mode: 'open' });
  const heldLock = Promise.withResolvers(), release = Promise.withResolvers();
  const holder = other.withWalletLock(lane, async () => {
    heldLock.resolve();
    await release.promise;
  });
  t.after(async () => { release.resolve(); await holder.catch(() => {}); other.close(); });
  await heldLock.promise;
  await refused(w.retire(), 'journal_locked', 503);
  await refused(w.retire(signed), 'journal_locked', 503);
  assert.deepEqual(w.events(), []);
  assert.deepEqual([w.health(), (await w.view()).retirement], ['none', null]);
  release.resolve();
  await holder;
});

test('a repeated retire request after retired answers retired and writes nothing, also after a late wallet result is saved', async t => {
  const w = await retirementWorld(t, [SPENT, SPENT], { expectJournalUnchanged: false });
  assert.deepEqual(await w.retire(), retired);
  assert.deepEqual(await w.retire(), retired);
  assert.deepEqual(await w.retire(signed), retired);
  assert.equal(w.spy.calls.length, 1);
  assert.deepEqual(w.events(), expectedEvents(w, 'retired'));

  assert.deepEqual(await w.result(), { status: 200, recorded: true, count: 1 });
  for (const round of ['before', 'after']) {
    if (round === 'after') await w.restart();
    assert.deepEqual(await w.retire(), retired);
    assert.deepEqual(await w.retire(signed), retired);
    assert.equal(w.spy.calls.length, 1);
    assert.deepEqual(w.events(), expectedEvents(w, 'retired'));
    assert.deepEqual([w.health(), (await w.view()).retirement], ['retired', 'retired']);
  }
  await w.restart({ recorder: null });
  assert.deepEqual(await w.retire(), retired);
  assert.equal(w.spy.calls.length, 1);
  assert.deepEqual(w.events(), expectedEvents(w, 'retired'));

  const read = heldRead(), race = await retirementWorld(t, [read.read, SPENT], { expectJournalUnchanged: false });
  const slow = race.retire();
  await Promise.race([read.started, slow]);
  assert.deepEqual(await race.retire(), retired);
  assert.deepEqual(await race.result(), { status: 200, recorded: true, count: 1 });
  read.resolve(SPENT);
  assert.deepEqual(await slow, retired);
  assert.deepEqual(race.events(), expectedEvents(race, 'retired'));
});

test('retirement refuses readback_only and writes nothing when the configured journal has no withWalletLock', async t => {
  for (const routerJournal of [j => ({ get: j.get, put: j.put, entries: j.entries }), () => null]) {
    const w = await retirementWorld(t, [SPENT], { routerJournal });
    await refused(w.retire(), 'readback_only');
    await refused(w.retire(signed), 'readback_only');
    assert.deepEqual(w.events(), []);
    assert.deepEqual([w.health(), (await w.view()).retirement], ['none', null]);
  }
});

// The native transport owns a separate issuance journal. Here we can
// establish app lane reuse after a real receipt, independently of payment.
test('two signed Agreements on one app lane retain separate histories and the latest verified receipt after restart', async t => {
  const app = await evidenceApp(t), { h, ports } = app;
  const calls = recordWalletCalls(ports.delivery);
  const buyer = party('buyer'), seller = party('seller');
  let signed, observedNonce = 0;
  const held = await openHeldTransport({ readNode: (url, call) => call?.message === 'getAddressNonce'
    ? { result: 200, response: observedNonce } : readCreate(signed, url, call) ?? bridgeReads(url, call) });
  t.after(() => held.close());
  const jobs = [];
  for (const nonce of [1, 2]) {
    const jobId = String(nonce).padStart(26, '0');
    const artifact = signedAgreement(buyer, seller, jobId, nonce === 1 ? 24576 : 24575, nonce === 1 ? '"' : '\\');
    const input = { writer: buyer.primaryClaim, artifactKind: 'Agreement', logicalAddress: 'dacs3:agreement:' + jobId, artifact };
    let bridge;
    signed = undefined;
    const w = await claimEvidence(app, { address: buyer.address, nonce, jobId, async issue({ id }) {
      bridge = installedBridge(ports, held, id, h.app.services.clientJournal);
      const answer = await bridge.anchor(input, TEST_FEE_LIMIT.feeCeilingOs);
      assert.deepEqual([answer.status, answer.code], ['indeterminate', 'outcome_unknown']);
      assert.deepEqual(calls.map(c => c.id), [...jobs.map(j => j.id), id]);
      const request = calls.at(-1).request.params[0];
      assert.deepEqual(request.transaction.content.data[1].data, artifact);
      assert.equal(request.transaction.content.nonce, nonce);
      // Sign once, using the same key order as the canonical browser journal.
      const node = new (signingNode(buyer, nonce, 7, content => JSON.parse(canonicalize(content))))();
      signed = await node.sign(structuredClone(request.transaction));
      const lane = walletLane({ network: request.network, chainIdentity: signed.content.chainIdentity, address: buyer.address });
      return { lane, stage: 'broadcast-started', hash: signed.hash, nonce, signatureDomain: BARE_HASH_FORM, signedTransaction: signed,
        approved: { ...request, nonce, transaction: answer.plan.unsignedTransaction } };
    } });
    jobs.push(w);
    assert.equal(w.lane, jobs[0].lane);
    assert.ok(bytes(w.first) > 65536);
    assert.ok(bytes({ token: w.token, ...write(w.accepted) }) <= maximum);
    const original = JSON.stringify(signed.content);
    assert.equal(hashOf(original), signed.hash);
    await both(w);
    assert.equal((await w.current()).stage, 'sr2-readback-pending');
    observedNonce = nonce;
    const result = await bridge.resume(input);
    await visibleWithoutIssuance(held, input, signed, result);
    const current = await w.current();
    assert.equal(JSON.stringify(current.signedTransaction.content), original);
    assert.deepEqual(current.signedTransaction, signed);
    assert.deepEqual([current.stage, current.nonce, current.lane], ['broadcast-accepted', nonce, w.lane]);
    assert.deepEqual([current.anchorReceipt.transactionRef.value, current.observation], [signed.hash, 'native-read-visible']);
    assert.ok(bytes(current) <= maximum + headroom);
    assert.equal(h.app.services.ops.get('buyer', w.id).status, 'agreement_pending');
    assert.equal(calls.length, nonce);
  }
  const [first, second] = jobs;
  assert.notEqual(first.hash, second.hash);
  assert.notEqual(first.id, second.id);
  const latest = await second.current();
  await app.restart(false);
  for (const job of jobs) {
    assert.deepEqual(job.events().map(e => e.record), [job.first, job.accepted]);
    assert.deepEqual((await job.get()).record, latest);
    assert.equal(h.app.services.ops.get('buyer', job.id).status, 'agreement_pending');
  }
});

test('a submitted browser result with no program or transaction keeps the Agreement pending and the wallet occupied',
  t => clientTransition(t, { report: true, missing: 'program' }));

test('a storage program with no matching transaction keeps the Agreement pending and the wallet occupied',
  t => clientTransition(t, { report: true, missing: 'transaction' }));

test('an included CREATE awaits the committed block result before the wallet can be used again',
  t => clientTransition(t, { report: true, missing: 'result' }));

test('a confirmed block must list the signed CREATE before the wallet can be used again',
  t => clientTransition(t, { report: true, missing: 'block' }));
