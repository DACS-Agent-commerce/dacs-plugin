// Stop-file guards on Agreement CREATE seams (challenge, claim, pass, resume), mixed CREATE evidence
// journal and result routes, late-stop rollback and out-of-transaction suspension commit across
// removal and restart (F1, F9, F10, F19-F22, F24-F26; T1, T8, T13-T16, T19, T20, C2, C6).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { canonicalize } from '@kynesyslabs/dacs';
import { createPaidSendAuthorizer } from '@kynesyslabs/dacs-client';

const { createStopFileCheckSync } = await import('../src/stop-file.mjs');
const { OperationError } = await import('../src/operations.mjs');
const { createStopGuard } = await import('../src/stop-guard.mjs');
const { createAgreementCreateRouter } = await import('../src/portal/agreement-create-routes.mjs');
const { CREATE_JOURNAL_HEADER } = await import('../src/portal/agreement-create-delivery.mjs');
const { createPortalRouter } = await import('../src/portal/routes.mjs');
const { createLogger } = await import('../src/util/log.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { deliveryWorld, SIGNED_HASH, signedHistory } = await import('./helpers/create-delivery-world.mjs');
const { claimEvidence, evidenceApp, mountEvidence } = await import('./helpers/create-evidence-world.mjs');
const { testCreateAdmission } = await import('./helpers/create-grant.mjs');
const { PUBLIC_ORIGIN } = await import('./helpers/relay-world.mjs');
const { issuedCreate, lane, signedWorld } = await import('./helpers/signed-relay-world.mjs');

const HERE = fileURLToPath(new URL('.', import.meta.url));
const SILENT_LOGGER = createLogger({ level: 'error', sink: () => {} });

// With `world`, a signedWorld, the routes use its database, its folder's stop file and its signed admission; it closes itself.
async function serveCreateWithStop(t, { stopWrap = null, dbPath = null, world = null } = {}) {
  const dataDir = world?.dir ?? mkdtempSync(join(tmpdir(), 'dacs-kill-create-'));
  if (!world) t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const path = dbPath ?? join(dataDir, 'state.db');
  const w = world?.w ?? deliveryWorld({ path });
  if (!world) t.after(() => w.close());
  const rawStop = createStopFileCheckSync({ dataDir, logger: SILENT_LOGGER });
  const stopped = stopWrap ? stopWrap(rawStop, dataDir) : rawStop;
  w.gates.stopped = stopped;
  const stopGuard = createStopGuard({ stopped, db: w.db, dataDir, now: w.clock.now, logger: SILENT_LOGGER });
  stopGuard.start();

  const app = express(), signedAdmission = w.admission ?? testCreateAdmission({ ...w, now: w.clock.now }).admission;
  app.use(createAgreementCreateRouter({ ...w, signedAdmission, stopGuard, logger: SILENT_LOGGER, now: w.clock.now }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const post = async (action, body, { id = 'purchase', journal, raw = false } = {}) => {
    const response = await fetch(`${origin}/portal/api/purchase/${id}/agreement-create/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(journal ? { [CREATE_JOURNAL_HEADER]: journal } : {}) },
      body: raw ? body : canonicalize(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const killPath = join(dataDir, 'KILL');
  const rows = (id = 'purchase') => w.db.prepare('SELECT * FROM stop_suspensions WHERE operation_id = ?').all(id);
  const recoveryStart = () => {
    const base = w.start();
    const rec = Object.freeze({ ...base, recovery: true });
    w.starts.current = (opId) => (opId === 'purchase' ? rec : null);
    w.starts.get = (startId) => (startId === rec.id ? rec : null);
    return rec;
  };
  return { w, dataDir, path, killPath, stopGuard, post, rows, recoveryStart, origin };
}

async function claimThroughRouter(post, w, start) {
  const ch = await post('challenge', { token: 'purchase', start: start.id });
  assert.equal(ch.status, 200, JSON.stringify(ch));
  const sig = Buffer.from(w.wallet.signBytes(ch.body.message)).toString('base64url');
  const claimed = await post('claim', { token: 'purchase', challengeId: ch.body.challengeId, signature: sig, feeCeilingOs: ch.body.delivery.feeCeilingOs });
  assert.equal(claimed.status, 200, JSON.stringify(claimed));
  return { ch, claimed };
}

test('T1 & C2: CREATE routes refuse writes_stopped before parsing under KILL, write no row for unknown ids, and preserve suspension across failed admission', async (t) => {
  const { w, killPath, post, rows, recoveryStart } = await serveCreateWithStop(t);
  await w.send();
  writeFileSync(killPath, '');

  // Pre-auth middleware stops before raw body parse on all four CREATE effect routes, saving a pause only for the purchase's owner token.
  for (const action of ['challenge', 'claim', 'pass', 'resume']) {
    w.db.prepare('DELETE FROM stop_suspensions').run();
    const bad = await post(action, '{not-canonical-json', { raw: true });
    assert.equal(bad.status, 409, `${action} status`);
    assert.equal(bad.body.error, 'writes_stopped', `${action} code`);
    assert.ok(bad.body.message.includes('stop file'), `${action} fixed message`);
    for (const [label, opts, body] of [
      ['wrong token', {}, { token: 'wrong', start: 's' }],
      ['no token', {}, { start: 's' }],
      ['unknown purchase', { id: 'no-such-purchase' }, { token: 'purchase', start: 's' }],
    ]) {
      const res = await post(action, body, opts);
      assert.deepEqual(res, bad, `${action} ${label}`);
    }
    assert.equal(w.db.prepare('SELECT * FROM stop_suspensions').all().length, 0, `${action} unauthenticated writes no row`);
    const own = await post(action, { token: 'purchase', start: 's' });
    assert.deepEqual(own, bad, `${action} owned matches`);
    assert.equal(rows().length, 1, `${action} owned saves one suspension row`);
  }
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM challenges').get().n, 0, 'zero challenges issued');
  rmSync(killPath);

  // Late stop at delivery.gate() (before authenticate) saves no pause for a wrong token or unknown purchase, and saves one for the owner token.
  {
    let armed = false, count = 0;
    const late = await serveCreateWithStop(t, {
      stopWrap: (raw, dir) => () => { if (armed) { count += 1; if (count === 2) writeFileSync(join(dir, 'KILL'), ''); } return raw(); },
    });
    await late.w.send();
    armed = true;
    const foreign = await late.post('challenge', { token: 'wrong', start: 's' });
    assert.equal(foreign.status, 409);
    assert.equal(foreign.body.error, 'writes_stopped');
    assert.equal(late.rows().length, 0, 'gate writes_stopped with wrong token saves no row');
    rmSync(late.killPath);
    count = 0;
    const owned = await late.post('challenge', { token: 'purchase', start: 's' });
    assert.deepEqual(owned, foreign, 'gate writes_stopped owner answer matches');
    assert.equal(late.rows().length, 1, 'gate writes_stopped with owner token saves one row');
  }

  // Failed admission while suspended and open leaves the suspension row intact.
  const start = w.start();
  assert.equal((await post('challenge', { token: 'wrong', start: start.id })).status, 404);
  assert.equal((await post('challenge', { token: 'purchase', start: 'dead-start' })).status, 409);
  assert.equal(rows().length, 1, 'failed challenge admission preserves suspension');

  // Explicit challenge clears suspension once fully admitted; prepare claim then re-suspend.
  const ch = await post('challenge', { token: 'purchase', start: start.id });
  assert.equal(ch.status, 200);
  assert.equal(rows().length, 0, 'admitted explicit challenge clears suspension');

  // Re-suspend before claim, then verify bad claim signature leaves both challenge and suspension untouched.
  writeFileSync(killPath, '');
  assert.equal((await post('claim', { token: 'purchase', challengeId: ch.body.challengeId, signature: 'A'.repeat(86), feeCeilingOs: ch.body.delivery.feeCeilingOs })).status, 409);
  rmSync(killPath);
  assert.equal(rows().length, 1);

  const badSig = await post('claim', { token: 'purchase', challengeId: ch.body.challengeId, signature: 'A'.repeat(86), feeCeilingOs: ch.body.delivery.feeCeilingOs });
  assert.equal(badSig.status, 400);
  assert.equal(badSig.body.error, 'bad_signature');
  assert.equal(rows().length, 1, 'bad signature leaves suspension intact');
  assert.equal(w.db.prepare('SELECT consumed_at FROM challenges WHERE id = ?').get(ch.body.challengeId).consumed_at, null, 'challenge unconsumed');

  // A valid claim leaves the challenge, the delivery and the suspension too. Once a fresh challenge clears the suspension it succeeds.
  const goodSig = Buffer.from(w.wallet.signBytes(ch.body.message)).toString('base64url');
  const goodClaim = { token: 'purchase', challengeId: ch.body.challengeId, signature: goodSig, feeCeilingOs: ch.body.delivery.feeCeilingOs };
  const beforeClaim = databaseRows(w.db), suspendedClaim = await post('claim', goodClaim);
  assert.deepEqual([suspendedClaim.status, suspendedClaim.body.error, rows().length], [409, 'writes_suspended', 1]);
  assert.equal(databaseRows(w.db), beforeClaim, 'a suspended claim claims and saves nothing');
  assert.equal((await post('challenge', { token: 'purchase', start: start.id })).status, 200);
  assert.equal(rows().length, 0);
  const claimed = await post('claim', goodClaim);
  assert.equal(claimed.status, 200);
  assert.equal(rows().length, 0);

  // Suspend after claim and test failed admissions on pass and resume.
  const recStart = recoveryStart();
  writeFileSync(killPath, '');
  assert.equal((await post('pass', { token: 'purchase', start: recStart.id, hash: SIGNED_HASH, history: signedHistory }, { journal: claimed.body.journalCapability })).status, 409);
  rmSync(killPath);
  assert.equal(rows().length, 1);

  // Automatic pass refuses writes_suspended.
  const suspendedPass = await post('pass', { token: 'purchase', start: recStart.id, hash: SIGNED_HASH, history: signedHistory }, { journal: claimed.body.journalCapability });
  assert.equal(suspendedPass.status, 409);
  assert.equal(suspendedPass.body.error, 'writes_suspended');
  assert.equal(rows().length, 1);

  // Resume with wrong token, dead Start, non-recovery Start, or wrong journal capability refuses and keeps row.
  assert.equal((await post('resume', { token: 'wrong', start: recStart.id }, { journal: claimed.body.journalCapability })).status, 404);
  assert.equal((await post('resume', { token: 'purchase', start: 'dead-start' }, { journal: claimed.body.journalCapability })).status, 409);
  assert.equal((await post('resume', { token: 'purchase', start: recStart.id }, { journal: 'x'.repeat(43) })).status, 404);
  assert.equal(rows().length, 1);

  // Fully admitted explicit CREATE resume clears row and emits zero passes/challenges/relays; then pass succeeds.
  const eventsBefore = w.delivery.events(claimed.body.delivery.id).length;
  const resumed = await post('resume', { token: 'purchase', start: recStart.id }, { journal: claimed.body.journalCapability });
  assert.equal(resumed.status, 200);
  assert.deepEqual(resumed.body, { resumed: true });
  assert.equal(rows().length, 0);
  assert.equal(w.delivery.events(claimed.body.delivery.id).length, eventsBefore, 'resume appends nothing');

  const okPass = await post('pass', { token: 'purchase', start: recStart.id, hash: SIGNED_HASH, history: signedHistory }, { journal: claimed.body.journalCapability });
  assert.equal(okPass.status, 200);
  assert.ok(okPass.body.relayAccess?.capability);

  // Explicit CREATE routes on a paused purchase keep the pause row when refused (held after a restart, expired/closed delivery, duplicate claim) and remove it only when accepted.
  {
    const c = await serveCreateWithStop(t);
    await c.w.send();
    const s1 = c.w.start();
    const suspend = async () => {
      writeFileSync(c.killPath, '');
      assert.equal((await c.post('challenge', { token: 'purchase', start: s1.id })).status, 409);
      rmSync(c.killPath);
      assert.equal(c.rows().length, 1);
    };
    await suspend();
    c.w.gates.recoveryHeld = () => true;
    assert.deepEqual((await c.post('challenge', { token: 'purchase', start: s1.id })).body.error, 'recovery_held');
    assert.equal(c.rows().length, 1, 'held challenge keeps pause row');
    assert.deepEqual((await c.post('claim', { token: 'purchase', challengeId: 'c', signature: 's', feeCeilingOs: c.w.delivery.forOperation('purchase').feeCeilingOs })).body.error, 'recovery_held');
    assert.equal(c.rows().length, 1, 'held claim keeps pause row');
    // This Start is no recovery Start, and a resume asks for that first.
    assert.deepEqual((await c.post('resume', { token: 'purchase', start: s1.id })).body.error, 'start_not_recovery');
    assert.equal(c.rows().length, 1, 'refused resume keeps pause row');
    c.w.gates.recoveryHeld = () => false;

    // Challenge refusal after bindStart (e.g. challenge issuance failure) must not remove the pause row.
    const origIssue = c.w.challenges.issue;
    c.w.challenges.issue = () => { throw new OperationError('challenge_refused', 'challenge_refused'); };
    const refusedCh = await c.post('challenge', { token: 'purchase', start: s1.id });
    c.w.challenges.issue = origIssue;
    assert.equal(refusedCh.status, 409);
    assert.equal(c.rows().length, 1, 'refused challenge after bindStart keeps pause row');

    // Accepted challenge removes pause; then claim; then re-suspend and verify duplicate claim without verifyAndConsume keeps pause.
    const chOk = await c.post('challenge', { token: 'purchase', start: s1.id });
    assert.equal(chOk.status, 200);
    assert.equal(c.rows().length, 0);
    const sig = Buffer.from(c.w.wallet.signBytes(chOk.body.message)).toString('base64url');
    const clOk = await c.post('claim', { token: 'purchase', challengeId: chOk.body.challengeId, signature: sig, feeCeilingOs: chOk.body.delivery.feeCeilingOs });
    assert.equal(clOk.status, 200);

    await suspend();
    const dupClaim = await c.post('claim', { token: 'purchase', challengeId: 'any', signature: 'any', feeCeilingOs: chOk.body.delivery.feeCeilingOs });
    assert.equal(dupClaim.status, 200);
    assert.equal(dupClaim.body.journalCapability, undefined);
    assert.equal(c.rows().length, 1, 'duplicate claim without consume keeps pause row');
    const rec = c.recoveryStart();
    const autoPass = await c.post('pass', { token: 'purchase', start: rec.id, hash: SIGNED_HASH, history: signedHistory }, { journal: clOk.body.journalCapability });
    assert.deepEqual([autoPass.status, autoPass.body.error], [409, 'writes_suspended']);
    const resumedOk = await c.post('resume', { token: 'purchase', start: rec.id }, { journal: clOk.body.journalCapability });
    assert.equal(resumedOk.status, 200);
    assert.equal(c.rows().length, 0, 'accepted resume removes pause row');
  }
});

test('T19, T20 & C2: CREATE result stays passive under KILL, mixed journal preserves refusal order before first broadcast-started, and suspended journal waits for explicit CREATE resume', async (t) => {
  const wallClock = { at: Date.now(), now: () => wallClock.at };
  const app = await evidenceApp(t, undefined, {}, wallClock);
  const w = await claimEvidence(app);
  const { h } = app;
  const killPath = join(h.dataDir, 'KILL');
  const rows = () => h.app.db.prepare('SELECT * FROM stop_suspensions WHERE operation_id = ?').all(w.id);

  writeFileSync(killPath, '');

  // T19: CREATE /result records passively while KILL is present and writes no suspension row.
  const r1 = await w.result();
  assert.deepEqual(r1, { status: 200, recorded: true, count: 1 });
  const r2 = await w.result();
  assert.deepEqual(r2, { status: 200, recorded: true, count: 1 });
  assert.equal(rows().length, 0, 'passive /result writes no suspension row');

  // C2 mixed journal under KILL: malformed (400), oversized (413), wrong capability (404), wrong token (404), unlinked wallet (404) all precede effect guard and write no row.
  assert.equal((await w.send('journal', '{not-json')).status, 400);
  assert.equal((await w.send('journal', '{"a":"' + 'x'.repeat(600_000) + '"}')).status, 413);
  assert.equal((await w.send('journal', { op: 'put', lane: w.lane, record: w.first }, 'x'.repeat(43))).status, 404);
  assert.equal((await w.send('journal', canonicalize({ token: 'wrong', op: 'put', lane: w.lane, record: w.first }))).status, 404);
  h.app.db.prepare('DELETE FROM wallets WHERE address = ?').run(w.address);
  assert.equal((await w.put(w.first)).status, 404);
  h.app.db.prepare("INSERT INTO wallets VALUES (?, 'buyer', 'ed25519', ?, ?)").run(w.address, new Date().toISOString(), 'linked-' + w.address);
  assert.equal(rows().length, 0, 'unauthenticated or malformed journal puts write no suspension row');

  // T20: journal get stays passive under KILL.
  assert.deepEqual(await w.get(), { status: 200, record: null });

  // T20: fully admitted first broadcast-started under KILL -> 409 writes_stopped + commits 1 suspension row + appends nothing.
  const stoppedPut = await w.put(w.first);
  assert.equal(stoppedPut.status, 409);
  assert.equal(stoppedPut.error, 'writes_stopped');
  assert.equal(rows().length, 1, 'admitted first put commits one suspension row');
  assert.deepEqual(w.events(), []);
  assert.equal(await w.current(), undefined);

  // Remove KILL: unauthenticated put cannot clear; admitted automatic first put answers 409 writes_suspended.
  rmSync(killPath);
  assert.equal((await w.send('journal', { op: 'put', lane: w.lane, record: w.first }, 'x'.repeat(43))).status, 404);
  assert.equal(rows().length, 1);
  const suspendedPut = await w.put(w.first);
  assert.equal(suspendedPut.status, 409);
  assert.equal(suspendedPut.error, 'writes_suspended');
  assert.deepEqual(w.events(), []);

  // Explicit CREATE resume clears row -> then first broadcast-started succeeds.
  const recStart = h.app.services.switchOn.starts.issue(h.app.services.ops.get('buyer', w.id), w.address);
  const recovery = Object.freeze({ ...recStart, recovery: true });
  const origCurrent = h.app.services.switchOn.starts.current;
  const origGet = h.app.services.switchOn.starts.get;
  h.app.services.switchOn.starts.current = (id) => (id === w.id ? recovery : origCurrent(id));
  h.app.services.switchOn.starts.get = (id) => (id === recovery.id ? recovery : origGet(id));
  const resumed = await w.send('resume', { start: recovery.id });
  assert.deepEqual(resumed, { status: 200, resumed: true });
  assert.equal(rows().length, 0);

  const okPass = await w.send('pass', { start: recovery.id, hash: w.hash, history: signedHistory });
  assert.equal(okPass.status, 200, JSON.stringify(okPass));
  const okPut = await w.put(w.first);
  assert.equal(okPut.status, 200, JSON.stringify(okPut));
  assert.equal(okPut.stored, true);

  // T20/F21: matching broadcast-accepted over retained broadcast-started stays passive even under KILL.
  writeFileSync(killPath, '');
  const acc = await w.put(w.accepted);
  assert.equal(acc.status, 200);
  assert.equal(acc.stored, true);
  assert.deepEqual(await w.get(), { status: 200, record: w.pending });
});

test('C6: late KILL at check N=2..K rolls back CREATE challenge, claim, pass, journal put and ordinary protocol/recheck, commits one row out-of-transaction, and persists across restart', async (t) => {
  // 1. CREATE challenge: count K >= 3, then inject KILL at N = 2..K on fresh fixtures.
  let challengeK = 0;
  {
    let armed = false;
    const ctx = await serveCreateWithStop(t, { stopWrap: (raw) => () => { if (armed) challengeK += 1; return raw(); } });
    await ctx.w.send();
    const start = ctx.w.start();
    armed = true;
    assert.equal((await ctx.post('challenge', { token: 'purchase', start: start.id })).status, 200);
  }
  assert.ok(challengeK >= 3, `challenge K=${challengeK} >= 3`);
  for (let n = 2; n <= challengeK; n++) {
    let armed = false, count = 0;
    const ctx = await serveCreateWithStop(t, {
      stopWrap: (raw, dir) => () => { if (armed) { count += 1; if (count === n) writeFileSync(join(dir, 'KILL'), ''); } return raw(); },
    });
    await ctx.w.send();
    const start = ctx.w.start();
    armed = true;
    const res = await ctx.post('challenge', { token: 'purchase', start: start.id });
    assert.equal(res.status, 409, `challenge N=${n}`);
    assert.equal(res.body.error, 'writes_stopped', `challenge N=${n}`);
    assert.equal(ctx.w.db.prepare('SELECT COUNT(*) AS n FROM challenges').get().n, 0, `challenge N=${n} rolled back`);
    assert.equal(ctx.w.db.prepare('SELECT start_record_id FROM agreement_create_deliveries WHERE operation_id = ?').get('purchase').start_record_id, null, `challenge N=${n} bind rolled back`);
    assert.equal(ctx.rows().length, 1, `challenge N=${n} committed suspension row`);
    assert.equal(ctx.stopGuard.status().suspension.acknowledged, true);
    // Remove KILL and verify explicit retry clears and runs once.
    rmSync(ctx.killPath);
    armed = false;
    assert.equal((await ctx.post('challenge', { token: 'purchase', start: start.id })).status, 200, `challenge N=${n} explicit retry`);
    assert.equal(ctx.rows().length, 0);
  }

  // Failed admission at final callback index K writes no suspension row (dead Start on challenge).
  {
    let armed = false, count = 0;
    const ctx = await serveCreateWithStop(t, {
      stopWrap: (raw, dir) => () => { if (armed) { count += 1; if (count === challengeK) writeFileSync(join(dir, 'KILL'), ''); } return raw(); },
    });
    await ctx.w.send();
    armed = true;
    const res = await ctx.post('challenge', { token: 'purchase', start: 'dead-start' });
    assert.equal(res.status, 409);
    assert.equal(res.body.error, 'start_not_live');
    assert.equal(ctx.rows().length, 0, 'failed admission before final callback writes no row');
  }

  // 2. CREATE claim: count K >= 3, then inject KILL at N = 2..K on fresh fixtures.
  let claimK = 0;
  {
    let armed = false;
    const ctx = await serveCreateWithStop(t, { stopWrap: (raw) => () => { if (armed) claimK += 1; return raw(); } });
    await ctx.w.send();
    const start = ctx.w.start();
    const ch = await ctx.post('challenge', { token: 'purchase', start: start.id });
    const sig = Buffer.from(ctx.w.wallet.signBytes(ch.body.message)).toString('base64url');
    armed = true;
    assert.equal((await ctx.post('claim', { token: 'purchase', challengeId: ch.body.challengeId, signature: sig, feeCeilingOs: ch.body.delivery.feeCeilingOs })).status, 200);
  }
  assert.ok(claimK >= 3, `claim K=${claimK} >= 3`);
  for (let n = 2; n <= claimK; n++) {
    let armed = false, count = 0;
    const ctx = await serveCreateWithStop(t, {
      stopWrap: (raw, dir) => () => { if (armed) { count += 1; if (count === n) writeFileSync(join(dir, 'KILL'), ''); } return raw(); },
    });
    await ctx.w.send();
    const start = ctx.w.start();
    const ch = await ctx.post('challenge', { token: 'purchase', start: start.id });
    const sig = Buffer.from(ctx.w.wallet.signBytes(ch.body.message)).toString('base64url');
    armed = true;
    const res = await ctx.post('claim', { token: 'purchase', challengeId: ch.body.challengeId, signature: sig, feeCeilingOs: ch.body.delivery.feeCeilingOs });
    assert.equal(res.status, 409, `claim N=${n}`);
    assert.equal(res.body.error, 'writes_stopped', `claim N=${n}`);
    assert.equal(ctx.w.db.prepare('SELECT consumed_at FROM challenges WHERE id = ?').get(ch.body.challengeId).consumed_at, null, `claim N=${n} challenge unconsumed`);
    assert.equal(ctx.w.delivery.forOperation('purchase').state, 'issued', `claim N=${n} delivery stays issued`);
    assert.equal(ctx.rows().length, 1, `claim N=${n} committed suspension row`);
    rmSync(ctx.killPath);
    armed = false;
    const before = databaseRows(ctx.w.db), again = await ctx.post('claim', { token: 'purchase', challengeId: ch.body.challengeId, signature: sig, feeCeilingOs: ch.body.delivery.feeCeilingOs });
    assert.deepEqual([again.status, again.body.error, ctx.rows().length], [409, 'writes_suspended', 1], `claim N=${n} stays suspended`);
    assert.equal(databaseRows(ctx.w.db), before, `claim N=${n} saves nothing while suspended`);
    assert.equal((await ctx.post('challenge', { token: 'purchase', start: start.id })).status, 200, `claim N=${n} fresh challenge`);
    assert.equal(ctx.rows().length, 0);
    assert.equal((await ctx.post('claim', { token: 'purchase', challengeId: ch.body.challengeId, signature: sig, feeCeilingOs: ch.body.delivery.feeCeilingOs })).status, 200);
    assert.equal(ctx.rows().length, 0);
  }

  // Bad claim signature at final callback index K answers 400 bad_signature and writes no row.
  {
    let armed = false, count = 0;
    const ctx = await serveCreateWithStop(t, {
      stopWrap: (raw, dir) => () => { if (armed) { count += 1; if (count === claimK) writeFileSync(join(dir, 'KILL'), ''); } return raw(); },
    });
    await ctx.w.send();
    const start = ctx.w.start();
    const ch = await ctx.post('challenge', { token: 'purchase', start: start.id });
    armed = true;
    const res = await ctx.post('claim', { token: 'purchase', challengeId: ch.body.challengeId, signature: 'A'.repeat(86), feeCeilingOs: ch.body.delivery.feeCeilingOs });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'bad_signature');
    assert.equal(ctx.rows().length, 0);
  }

  // 3. CREATE pass: count K >= 3, then inject KILL at N = 2..K, remove KILL, verify automatic pass refuses writes_suspended and child-process restart persists!
  let passK = 0;
  {
    let armed = false;
    const ctx = await serveCreateWithStop(t, { stopWrap: (raw) => () => { if (armed) passK += 1; return raw(); } });
    await ctx.w.send();
    const start = ctx.w.start();
    const { claimed } = await claimThroughRouter(ctx.post, ctx.w, start);
    const rec = ctx.recoveryStart();
    armed = true;
    assert.equal((await ctx.post('pass', { token: 'purchase', start: rec.id, hash: SIGNED_HASH, history: signedHistory }, { journal: claimed.body.journalCapability })).status, 200);
  }
  assert.ok(passK >= 3, `pass K=${passK} >= 3`);
  for (let n = 2; n <= passK; n++) {
    let armed = false, count = 0;
    const ctx = await serveCreateWithStop(t, {
      stopWrap: (raw, dir) => () => { if (armed) { count += 1; if (count === n) writeFileSync(join(dir, 'KILL'), ''); } return raw(); },
    });
    await ctx.w.send();
    const start = ctx.w.start();
    const { claimed } = await claimThroughRouter(ctx.post, ctx.w, start);
    const rec = ctx.recoveryStart();
    armed = true;
    const res = await ctx.post('pass', { token: 'purchase', start: rec.id, hash: SIGNED_HASH, history: signedHistory }, { journal: claimed.body.journalCapability });
    assert.equal(res.status, 409, `pass N=${n}`);
    assert.equal(res.body.error, 'writes_stopped', `pass N=${n}`);
    assert.deepEqual(ctx.w.delivery.events(claimed.body.delivery.id), [], `pass N=${n} rolled back`);
    assert.equal(ctx.rows().length, 1, `pass N=${n} committed suspension row`);
    rmSync(ctx.killPath);
    armed = false;
    const retry = await ctx.post('pass', { token: 'purchase', start: rec.id, hash: SIGNED_HASH, history: signedHistory }, { journal: claimed.body.journalCapability });
    assert.equal(retry.status, 409, `pass N=${n} automatic retry suspended`);
    assert.equal(retry.body.error, 'writes_suspended');
    if (n === passK) {
      // Child-process restart check on this suspended DB before resuming it.
      const child = spawnSync(process.execPath, ['-e', `
        import assert from 'node:assert/strict';
        import { openDatabase } from './src/store/database.mjs';
        import { createStopFileCheckSync } from './src/stop-file.mjs';
        import { createStopGuard } from './src/stop-guard.mjs';
        const db = openDatabase(process.argv[1]);
        const stopped = createStopFileCheckSync({ dataDir: process.argv[2] });
        const guard = createStopGuard({ stopped, db, dataDir: process.argv[2] });
        guard.start();
        assert.equal(guard.status().writes, 'open');
        assert.equal(guard.status().suspension.acknowledged, true);
        assert.equal(guard.isSuspended('purchase'), true);
        assert.throws(() => guard.afterAuthorization({ operationId: 'purchase', route: 'agreement-create/pass', automatic: true }), { code: 'writes_suspended' });
        db.close();
      `, ctx.path, ctx.dataDir], { cwd: join(HERE, '..'), encoding: 'utf8' });
      assert.equal(child.status, 0, `child restart check failed: ${child.stderr}`);
    }
    assert.equal((await ctx.post('resume', { token: 'purchase', start: rec.id }, { journal: claimed.body.journalCapability })).status, 200);
    assert.equal((await ctx.post('pass', { token: 'purchase', start: rec.id, hash: SIGNED_HASH, history: signedHistory }, { journal: claimed.body.journalCapability })).status, 200);
  }

  // 4. Mixed journal first broadcast-started put: count K >= 2, inject KILL at N = 2..K.
  let journalK = 0;
  {
    const app = await evidenceApp(t);
    const w = await claimEvidence(app);
    const { h, ports, clock } = app;
    const rawStop = createStopFileCheckSync({ dataDir: h.dataDir, logger: SILENT_LOGGER });
    const counting = () => { journalK += 1; return rawStop(); };
    const stopGuard = createStopGuard({ stopped: counting, db: h.app.db, dataDir: h.dataDir, now: clock.now, logger: SILENT_LOGGER });
    const delivery = { ...ports.delivery, effectAuthority: (id) => (counting() ? { ok: false, reason: 'writes_stopped' } : ports.delivery.effectAuthority(id)) };
    const origin = await mountEvidence(t, { ...ports, delivery, stopGuard, accounts: h.app.services.accounts, now: clock.now });
    const ok = await w.send('journal', { op: 'put', lane: w.lane, record: w.first }, w.capability, origin);
    assert.equal(ok.status, 200);
  }
  assert.ok(journalK >= 2, `journal K=${journalK} >= 2`);
  for (let n = 2; n <= journalK; n++) {
    const app = await evidenceApp(t);
    const w = await claimEvidence(app);
    const { h, ports, clock } = app;
    let count = 0;
    const rawStop = createStopFileCheckSync({ dataDir: h.dataDir, logger: SILENT_LOGGER });
    const counting = () => { count += 1; if (count === n) writeFileSync(join(h.dataDir, 'KILL'), ''); return rawStop(); };
    const stopGuard = createStopGuard({ stopped: counting, db: h.app.db, dataDir: h.dataDir, now: clock.now, logger: SILENT_LOGGER });
    const delivery = { ...ports.delivery, effectAuthority: (id) => (counting() ? { ok: false, reason: 'writes_stopped' } : ports.delivery.effectAuthority(id)) };
    const origin = await mountEvidence(t, { ...ports, delivery, stopGuard, accounts: h.app.services.accounts, now: clock.now });
    const res = await w.send('journal', { op: 'put', lane: w.lane, record: w.first }, w.capability, origin);
    assert.equal(res.status, 409, `journal N=${n}`);
    assert.equal(res.error, 'writes_stopped', `journal N=${n}`);
    assert.deepEqual(w.events(), [], `journal N=${n} appended nothing`);
    assert.equal(await w.current(), undefined, `journal N=${n} projected nothing`);
    assert.equal(h.app.db.prepare('SELECT * FROM stop_suspensions WHERE operation_id = ?').all(w.id).length, 1, `journal N=${n} committed row`);
    rmSync(join(h.dataDir, 'KILL'));
    count = journalK + 10;
    const retry = await w.send('journal', { op: 'put', lane: w.lane, record: w.first }, w.capability, origin);
    assert.equal(retry.status, 409, `journal N=${n} automatic retry suspended`);
    assert.equal(retry.error, 'writes_suspended');
  }

  // 5. Ordinary purchase route (/protocol/recheck): late stop at N = 2 (after middleware, before post-auth check) commits row and keeps automatic retry suspended.
  {
    const dataDir = mkdtempSync(join(tmpdir(), 'dacs-kill-recheck-c6-'));
    t.after(() => rmSync(dataDir, { recursive: true, force: true }));
    const w = deliveryWorld({ path: join(dataDir, 'state.db') });
    t.after(() => w.close());
    let count = 0;
    const rawStop = createStopFileCheckSync({ dataDir, logger: SILENT_LOGGER });
    const stopped = () => { count += 1; if (count === 2) writeFileSync(join(dataDir, 'KILL'), ''); return rawStop(); };
    const stopGuard = createStopGuard({ stopped, db: w.db, dataDir, now: w.clock.now, logger: SILENT_LOGGER });
    stopGuard.start();
    let recheckCalls = 0;
    const purchases = { ...w.purchases, async protocolRecheck() { recheckCalls += 1; return { operation: w.load(), verification: null }; } };
    const app = express();
    app.use(createPortalRouter({
      config: { publicOrigin: PUBLIC_ORIGIN, dataDir, portalAutoAdvance: 'off', intentApproval: 'off', showcaseWalkthrough: 'off', showcaseReportView: false, showcaseLedger: false, sellerIdentities: 'off', embeddedWallet: { writes: 'off' }, identityWrites: 'held' },
      db: w.db, authServer: null, accounts: w.accounts, challenges: w.challenges, purchases, identityActions: {}, sellerIdentities: null,
      linkSecret: 'l'.repeat(40), logger: SILENT_LOGGER, authenticateProbeBearer: null, chain: null, now: w.clock.now,
      stopSync: stopped, stopGuard, timeline: { record() {} },
    }));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); }));
    const postRecheck = async () => {
      const r = await fetch(`http://127.0.0.1:${server.address().port}/portal/api/purchase/purchase/protocol/recheck`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'purchase' }),
      });
      return { status: r.status, body: await r.json() };
    };
    const res = await postRecheck();
    assert.equal(res.status, 409);
    assert.equal(res.body.error, 'writes_stopped');
    assert.equal(recheckCalls, 0);
    assert.equal(w.db.prepare('SELECT * FROM stop_suspensions WHERE operation_id = ?').all('purchase').length, 1);
    assert.equal(stopGuard.status().suspension.acknowledged, true);
    rmSync(join(dataDir, 'KILL'));
    count = 10;
    const retry = await postRecheck();
    assert.equal(retry.status, 409);
    assert.equal(retry.body.error, 'writes_suspended');
  }
});

test('a stop right after the CREATE delivery is saved refuses the wallet fetch, a later stop refuses each signed relay phase, and the same delivery ends in one confirmation and one broadcast', { timeout: 60_000 }, async (t) => {
  const s = await signedWorld(t, { stopFile: true });
  const { w, killPath, post, rows } = await serveCreateWithStop(t, { world: s });
  const all = (sql) => w.db.prepare(sql).all().map((row) => ({ ...row }));
  const deliveries = () => all('SELECT delivery_id, state FROM agreement_create_deliveries');
  const grants = () => all('SELECT * FROM signed_relay_grants');
  const admitted = () => all('SELECT phase FROM signed_relay_auth ORDER BY rowid').map(({ phase }) => phase);
  const atNode = () => [s.node.confirms.length, s.node.broadcasts.length];
  const stop = () => writeFileSync(killPath, '');
  const refused = { status: 409, body: { error: 'writes_stopped', message: 'writes are stopped while the stop file is present; readback stays available' } };

  // The delivery is saved, then the stop file appears: the wallet can fetch nothing and the purchase is paused once.
  const { start, content } = await issuedCreate(s, { bind: false, saved: stop });
  const [{ delivery_id: id }] = deliveries();
  const fetches = [['challenge', { token: 'purchase', start: start.id }], ['claim', { token: 'purchase', challengeId: 'none', signature: 'A'.repeat(86), feeCeilingOs: w.delivery.forOperation('purchase').feeCeilingOs }]];
  for (const [action, body] of fetches) assert.deepEqual(await post(action, body), refused, `${action} under the stop`);
  assert.deepEqual(deliveries(), [{ delivery_id: id, state: 'issued' }], 'the delivery stays issued');
  assert.deepEqual(all('SELECT id, consumed_at FROM challenges'), [], 'no challenge is issued or used up');
  assert.deepEqual(grants(), [], 'no relay grant exists');
  assert.deepEqual(rows().map(({ cause, route }) => [cause, route]), [['stopped', 'agreement-create/challenge']], 'one pause is saved');

  // The stop file goes: the buyer's own challenge lifts the pause, and one claim takes the delivery with its grant.
  rmSync(killPath);
  assert.equal(rows().length, 1, 'the pause outlives the stop file');
  const { claimed } = await claimThroughRouter(post, w, start);
  assert.deepEqual([claimed.body.delivery.id, claimed.body.delivery.state, rows()], [id, 'claimed', []]);
  const again = await post('claim', fetches[1][1]);
  assert.deepEqual(again, { status: 200, body: { delivery: { id, state: 'claimed' } } }, 'a second claim gives no second capability');
  assert.deepEqual(grants().map(({ kind, lane_stage: stage }) => [kind, stage]), [['create', 'unsigned']], 'one relay grant exists');
  assert.equal(all('SELECT id FROM challenges WHERE consumed_at IS NOT NULL').length, 1, 'one challenge is used up');

  // At the door the relay refuses before it reads the account's sign-in, so each read of the account is counted.
  let signIns = 0;
  Object.defineProperty(s.state, 'account', { get() { signIns += 1; return 'acct-relay'; } });
  const steps = lane(s, claimed.body.relayAccess), tx = s.signTx(content);
  async function stoppedAtDoor(sends) {
    const before = [signIns, admitted(), grants(), atNode(), s.node.calls.length];
    stop();
    for (const [phase, send] of Object.entries(sends)) {
      assert.deepEqual(await send(), refused, `${phase} under the stop`);
      assert.deepEqual([signIns, admitted(), grants(), atNode(), s.node.calls.length], before, `${phase} is refused at the door`);
    }
    rmSync(killPath);
  }

  // The stop file is back before the relay is used, then before the confirmation, the claim of the broadcast and the broadcast.
  await stoppedAtDoor({ bind: () => steps.bind(), signature: () => steps.signature('binding'), confirmTx: () => steps.confirm(tx),
    broadcast: () => steps.claim('a'.repeat(32), tx.hash), broadcastTx: () => steps.broadcast({ result: 200 }) });
  assert.deepEqual([admitted(), atNode()], [[], [0, 0]]);
  const leaseId = await steps.lease();
  await stoppedAtDoor({ confirmTx: () => steps.confirm(tx) });
  assert.deepEqual(atNode(), [0, 0]);
  const confirmed = await steps.confirm(tx);
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  await stoppedAtDoor({ broadcast: () => steps.claim(leaseId, tx.hash), broadcastTx: () => steps.broadcast(confirmed.body) });
  const taken = await steps.claim(leaseId, tx.hash);
  assert.equal(taken.status, 200, JSON.stringify(taken.body));
  await stoppedAtDoor({ broadcastTx: () => steps.broadcast(confirmed.body) });
  assert.deepEqual(atNode(), [1, 0]);
  const sent = await steps.broadcast(confirmed.body);
  assert.equal(sent.status, 200, JSON.stringify(sent.body));

  // The same purchase, delivery and grant reached the end: each phase admitted once, one confirmation and one broadcast.
  assert.deepEqual([s.node.confirms, s.node.broadcasts], [[tx], [tx]]);
  assert.deepEqual(admitted(), ['bind', 'signature', 'confirmTx', 'broadcast', 'broadcastTx']);
  assert.deepEqual(deliveries(), [{ delivery_id: id, state: 'claimed' }], 'no second delivery');
  assert.deepEqual(grants().map((grant) => [grant.operation_id, grant.lane_stage, grant.confirmed_hash]), [['purchase', 'signed', tx.hash]], 'no second grant');
  assert.deepEqual(rows(), []);
});

test('T13-T16: SDK paid-send stop barrier refuses active steps via raw stop callback and rejects async stop functions', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dacs-kill-sdk-barrier-'));
  try {
    const rawStop = createStopFileCheckSync({ dataDir, logger: SILENT_LOGGER });
    const authorize = createPaidSendAuthorizer({ approval: async () => true, stopped: rawStop });
    writeFileSync(join(dataDir, 'KILL'), '');
    await assert.rejects(authorize({}, {}, { feeCeilingOs: '1000' }), { code: 'writes_stopped' });
    rmSync(join(dataDir, 'KILL'));
    // Async callback is rejected by the SDK stop seam (K2/K3).
    assert.throws(() => createPaidSendAuthorizer({ approval: async () => true, stopped: async () => false }), { name: 'TypeError' });
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a CREATE claim or challenge that finds the delivery closed or expired leaves the pause', async (t) => {
  for (const state of ['closed', 'expired']) {
    const dir = mkdtempSync(join(tmpdir(), 'dacs-kill-create-')), w = deliveryWorld({ path: join(dir, 'state.db') });
    t.after(() => { w.close(); rmSync(dir, { recursive: true, force: true }); });
    let told = null;
    const forOperation = (id) => ({ ...w.delivery.forOperation(id), ...(told ? { state: told } : {}) });
    const c = await serveCreateWithStop(t, { world: { dir, w: { ...w, delivery: { ...w.delivery, forOperation } } } });
    await w.send();
    const issued = await c.post('challenge', { token: 'purchase', start: w.start().id });
    assert.equal(issued.status, 200, JSON.stringify(issued));
    c.stopGuard.commitObservation({ operationId: 'purchase', route: 'view' });

    if (state === 'closed') w.db.prepare("UPDATE operations SET status = 'cancelled' WHERE id = 'purchase'").run();
    // A newer Start is current, and the delivery is bound to the older one.
    const start = w.start(), signature = Buffer.from(w.wallet.signBytes(issued.body.message)).toString('base64url');
    const claimed = await c.post('claim', { token: 'purchase', challengeId: issued.body.challengeId, signature, feeCeilingOs: issued.body.delivery.feeCeilingOs });
    assert.deepEqual([claimed.status, claimed.body.delivery?.state, c.rows().length], [409, state, 1], `claim, ${state}`);

    told = state;
    const asked = await c.post('challenge', { token: 'purchase', start: start.id });
    assert.deepEqual([asked.status, asked.body.delivery?.state, c.rows().length], [409, state, 1], `challenge, ${state}`);
  }
});

test('createAgreementCreateRouter answers not_configured without changing rows when open, and falls back to operations.getByHandoff under KILL', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dacs-kill-create-nc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const w = deliveryWorld({ path: join(dir, 'state.db') });
  t.after(() => w.close());
  await w.send();
  const token = w.ops.handoffTokenFor('purchase');
  const { createHash } = await import('node:crypto');
  w.db.prepare("UPDATE operations SET handoff_token_hash = ?, handoff_expires_at = ? WHERE id = 'purchase'")
    .run(createHash('sha256').update(`dacs-handoff-hash:${token}`).digest('hex'), new Date(Date.now() + 3_600_000).toISOString());
  const start = w.start();
  const purchases = { ...w.purchases, portalOperation() { throw new OperationError('not_configured', 'TEST'); } };
  const c = await serveCreateWithStop(t, { world: { dir, w: { ...w, purchases, operations: w.ops } } });

  // Without KILL: authenticate throws not_configured, answers 503, and changes no row.
  const before = databaseRows(w.db);
  const open = await c.post('challenge', { token, start: start.id });
  assert.deepEqual([open.status, open.body.error], [503, 'not_configured']);
  assert.equal(databaseRows(w.db), before, 'no database row changes when not_configured');

  // Under KILL: stop middleware falls back to operations.getByHandoff, answers 409 writes_stopped,
  // records a pause only for the open purchase token, and leaves non-suspension rows unchanged.
  const nonSuspensionTables = ['operations', 'challenges', 'agreement_create_deliveries'];
  const snapshotOther = () => nonSuspensionTables.map((name) => w.db.prepare(`SELECT * FROM ${name}`).all());
  const otherBefore = snapshotOther();
  writeFileSync(c.killPath, '');
  const foreign = await c.post('challenge', { token: 'wrong-token-value', start: start.id });
  assert.deepEqual([foreign.status, foreign.body.error, c.rows().length], [409, 'writes_stopped', 0]);
  const owned = await c.post('challenge', { token, start: start.id });
  assert.deepEqual([owned.status, owned.body.error, c.rows().map((r) => r.operation_id)], [409, 'writes_stopped', ['purchase']]);
  assert.deepEqual(snapshotOther(), otherBefore);
});
