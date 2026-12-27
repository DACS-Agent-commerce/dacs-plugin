// Multi-process and cross-restart Pay tests (33w-21, 33w-24 a/b/c, 33w-30) on real child processes over one keystore.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createPayWorld, LISTING_ID } from '../helpers/pay-world.mjs';

const { markIssued } = await import('../../src/approval-records.mjs');
const WORKER = fileURLToPath(new URL('../helpers/pay-child.mjs', import.meta.url));

function runChild(payload, { timeoutMs = 90_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WORKER, JSON.stringify(payload)], {
      env: { ...process.env, NODE_ENV: 'test', DACS_TEST_ACTIVATION_FIXTURE: 'testnet-tp1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`child timeout (${payload.mode}): ${stderr}`)); }, timeoutMs);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      const lastLine = stdout.trim().split('\n').filter(Boolean).at(-1);
      let json = null;
      try { if (lastLine) json = JSON.parse(lastLine); } catch {}
      resolve({ exitCode: code, signal, json, stdout, stderr });
    });
  });
}

const waitFile = async (path, { exitPromise = null, timeoutMs = 30_000 } = {}) => {
  let exited = null;
  exitPromise?.then(r => { exited = r; }, err => { exited = { err }; });
  const end = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (exited) throw new Error(`child exited before creating ${path}: ${JSON.stringify(exited)}`);
    if (Date.now() > end) throw new Error(`timed out waiting for ${path}`);
    await new Promise(r => setTimeout(r, 25));
  }
};

const readJournal = home => JSON.parse(readFileSync(join(home, 'wallet.purchases.json'), 'utf8'));
const lockPathOf = home => join(home, 'wallet.purchase-lock');
const mkHome = t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pay-mp-')));
  chmodSync(dir, 0o700);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('33w-24 (a): two processes calling Pay at once leave 1 winner, 1 payment page, 1 signature and 1 send', async t => {
  const home = mkHome(t);
  const started = await runChild({ home, mode: 'start' });
  assert.equal(started.json?.code, null, started.stderr);
  const { id, priceOs, deadlineAt } = started.json;
  const readyFile = join(home, 'winner.ready'), goFile = join(home, 'winner.go');
  const winnerPromise = runChild({ home, mode: 'hold-at-approval2', purchaseId: id, priceOs, deadlineAt, readyFile, goFile });
  try {
    await waitFile(readyFile, { exitPromise: winnerPromise });
    // Contender tries while winner holds exclusive lock -> refused journal_locked before any page or wallet call.
    const loser = await runChild({ home, mode: 'pay', purchaseId: id, priceOs, deadlineAt });
    assert.equal(loser.json?.code, 'journal_locked', JSON.stringify(loser.json));
    assert.equal(loser.json?.pages ?? loser.json?.payPages ?? 0, 0);
    assert.equal(loser.json?.signatures, 0);
    assert.equal(loser.json?.broadcasts, 0);
  } finally {
    writeFileSync(goFile, 'go');
  }
  const winner = await winnerPromise;
  assert.equal(winner.json?.status, 'settled_verified', JSON.stringify(winner.json) + winner.stderr);
  assert.equal(winner.json?.payPages, 2);
  assert.equal(winner.json?.paymentPages, 1);
  assert.equal(winner.json?.signatures, 1);
  assert.equal(winner.json?.broadcasts, 1, '1 payment broadcast in winner (CREATE was in start child)');
});

test('33w-24 (b): process killed right after atomic claim leaves stale lock, issued tuple, and zero payment sends on recovery', async t => {
  const home = mkHome(t);
  const started = await runChild({ home, mode: 'start' });
  assert.equal(started.json?.code, null, started.stderr);
  const { id, priceOs, deadlineAt } = started.json;
  const readyFile = join(home, 'claimed.json');
  const killed = await runChild({ home, mode: 'kill-after-claim', purchaseId: id, priceOs, deadlineAt, readyFile });
  assert.equal(killed.signal, 'SIGKILL');
  const { revision: claimRev, ...counts } = JSON.parse(readFileSync(readyFile, 'utf8'));
  assert.deepEqual(counts, { questions: 1, payments: 1, signatures: 0, broadcasts: 0 });
  // Stale lock blocks a fresh child before any read under owner.
  assert.equal(existsSync(lockPathOf(home)), true, 'dead child left lock file');
  const blocked = await runChild({ home, mode: 'pay', purchaseId: id, priceOs, deadlineAt });
  assert.equal(blocked.json?.code, 'journal_locked');
  assert.deepEqual([blocked.json.payPages ?? blocked.json.pages, blocked.json.signatures, blocked.json.broadcasts], [0, 0, 0]);
  // Reopened journal has exact single-revision joint claim tuple: slot=issued, entry.payment=issued, active=id.
  const doc = readJournal(home);
  assert.equal(doc.revision, claimRev);
  assert.equal(doc.active, id);
  assert.equal(doc.entries[id].payment, 'issued');
  assert.equal(doc.useIntents[id]['2:payment'].writeState, 'issued');
  // Direct producer check: markIssued on the reopened approval section refuses approval_write_issued.
  assert.throws(() => markIssued({ approvals: doc.approvals, useIntents: doc.useIntents }, { purchaseId: id, slot: '2:payment' }), { code: 'approval_write_issued' });
  // Operator removes proven-dead lock file; recovery child refuses without sending any payment.
  unlinkSync(lockPathOf(home));
  const recovered = await runChild({ home, mode: 'pay', purchaseId: id, priceOs, deadlineAt });
  assert.notEqual(recovered.json?.status, 'settled_verified');
  assert.equal(recovered.json?.payPages ?? recovered.json?.pages, 0);
  assert.equal(recovered.json?.signatures, 0);
  assert.equal(recovered.json?.broadcasts, 0, 'zero payment broadcasts across both children');
  assert.equal(recovered.json?.guardEvents ?? 0, 0, 'zero native guard events in b');
});

test('33w-24 (c): process killed right after send and before report leaves 1 send total and issued journal tuple', async t => {
  const home = mkHome(t);
  const started = await runChild({ home, mode: 'start' });
  assert.equal(started.json?.code, null, started.stderr);
  const { id, priceOs, deadlineAt } = started.json;
  const readyFile = join(home, 'sent.json');
  const killed = await runChild({ home, mode: 'kill-after-send', purchaseId: id, priceOs, deadlineAt, readyFile });
  assert.equal(killed.signal, 'SIGKILL');
  assert.deepEqual(JSON.parse(readFileSync(readyFile, 'utf8')), { questions: 1, payments: 1, signatures: 1, broadcasts: 1 });
  assert.equal(existsSync(lockPathOf(home)), true);
  const blocked = await runChild({ home, mode: 'pay', purchaseId: id, priceOs, deadlineAt });
  assert.equal(blocked.json?.code, 'journal_locked');
  assert.deepEqual([blocked.json.payPages ?? blocked.json.pages, blocked.json.signatures, blocked.json.broadcasts], [0, 0, 0]);
  const doc = readJournal(home);
  assert.equal(doc.active, id);
  assert.equal(doc.entries[id].payment, 'issued');
  assert.equal(doc.useIntents[id]['2:payment'].writeState, 'issued');
  unlinkSync(lockPathOf(home));
  const recovered = await runChild({ home, mode: 'pay', purchaseId: id, priceOs, deadlineAt });
  assert.equal(recovered.json?.payPages ?? recovered.json?.pages, 0);
  assert.equal(recovered.json?.signatures, 0);
  assert.equal(recovered.json?.broadcasts, 0, 'no second payment broadcast');
});

test('33w-30: claimed payment killed before wallet.request blocks new buys even after SDK-only cancel', async t => {
  const home = mkHome(t);
  const started = await runChild({ home, mode: 'start' });
  const { id, priceOs, deadlineAt } = started.json;
  const readyFile = join(home, 'claimed30.json');
  const killed = await runChild({ home, mode: 'kill-after-claim', purchaseId: id, priceOs, deadlineAt, readyFile });
  assert.equal(killed.signal, 'SIGKILL');
  unlinkSync(lockPathOf(home));
  // Repeat returns original ID with zero pages or sends.
  const repeat = await runChild({ home, mode: 'buy', listingId: LISTING_ID, newPurchase: false });
  assert.equal(repeat.json?.purchaseId, id);
  assert.equal(repeat.json?.pages, 0);
  assert.equal(repeat.json?.signatures, 0);
  // newPurchase:true refuses purchase_wallet_blocked with first ID.
  const fresh = await runChild({ home, mode: 'buy', listingId: LISTING_ID, newPurchase: true });
  assert.equal(fresh.json?.code, 'purchase_wallet_blocked');
  assert.equal(fresh.json?.details?.blockingPurchaseId, id);
  assert.equal(fresh.json?.pages, 0);
  // Separate SDK-only cancel fixture leaves journal entry issued and wallet still blocked.
  const cancelled = await runChild({ home, mode: 'sdk-cancel', purchaseId: id });
  assert.equal(cancelled.json?.entryPayment, 'issued');
  assert.equal(cancelled.json?.active, id);
  const stillBlocked = await runChild({ home, mode: 'buy', listingId: 'other-report', newPurchase: true });
  assert.equal(stillBlocked.json?.code, 'purchase_wallet_blocked');
  assert.equal(stillBlocked.json?.details?.blockingPurchaseId, id);
});

test('33w-21: payment with lost report reply blocks all 6 new buys until verified settlement frees wallet', async t => {
  const home = mkHome(t);
  const world = await createPayWorld(t, { home });
  const first = await world.startAnchored();
  // Lose report reply after payment broadcast (keep hash unreported / unsettled).
  world.on('service.reportWalletResult', () => { throw new Error('lost report reply'); });
  world.on('service.protocolRecheck', () => { throw new Error('recheck deferred'); });
  const unpaid = await world.pay(first);
  assert.notEqual(unpaid.value?.status, 'settled_verified');
  assert.equal((await world.saved(first.id)).entry.payment, 'issued');

  // Same process: 2 buys (same listing newPurchase:true, another listing).
  for (const [listing, np] of [[LISTING_ID, true], ['second-report', false]]) {
    const r = await world.buy(listing, { newPurchase: np });
    assert.equal(r.code, 'purchase_wallet_blocked');
    assert.equal(r.details.blockingPurchaseId, first.id);
  }
  await world.close();

  // After restart + second child process: 4 more buys (same listing newPurchase:true & another listing, x2).
  for (const [listing, np] of [[LISTING_ID, true], ['second-report', false], [LISTING_ID, true], ['third-report', false]]) {
    const r = await runChild({ home, mode: 'buy', listingId: listing, newPurchase: np });
    assert.equal(r.json?.code, 'purchase_wallet_blocked');
    assert.equal(r.json?.details?.blockingPurchaseId, first.id);
    assert.equal(r.json?.pages, 0);
    assert.equal(r.json?.signatures, 0);
  }

  // Reopen, verify via reportWalletResult + protocolRecheck + reconcile -> wallet frees and next buy reaches Approval 1.
  const world2 = await createPayWorld(t, { home, startAt: world.clock.now() + 2000 });
  const txHash = world2.node.included.find(b => b.signed?.content?.type === 'native')?.signed?.hash;
  assert.ok(txHash, 'payment transaction included on node');
  await world2.service.reportWalletResult({ operationId: first.id, token: world2.readers.token(first.id), txHash });
  await world2.service.protocolRecheck({ operationId: first.id, token: world2.readers.token(first.id) });
  await world2.journal.withLock(owner => world2.reconciliation.run(owner, { purchaseId: first.id }));
  assert.equal((await world2.saved(first.id)).entry.payment, 'done');
  const next = await world2.startAnchored('fourth-report');
  assert.equal(next.startRes.code, null, next.startRes.message);
  assert.notEqual(next.id, first.id);
});

test('A lost wallet answer holds both debits across six new orders and a stop during readback', async t => {
  const home = mkHome(t), world = await createPayWorld(t, { home });
  const first = await world.startAnchored();
  world.on('guard.claimPreparedWrite', async run => {
    const claim = await run();
    world.node.mode = 'lost';
    return claim;
  });
  world.on('service.protocolRecheck', () => { throw new Error('read unavailable'); });
  const result = await world.pay(first);
  assert.equal(result.value.outcome.class, 'unknown');
  assert.equal(world.count('service.reportWalletResult'), 1);
  assert.equal(world.node.broadcasts, 2);
  const orders = [[LISTING_ID, true], ['other-report', false]];
  const before = await world.saved(first.id);
  assert.deepEqual([before.entry.payment, before.active, before.held], ['issued', first.id, ['anchor', 'payment']]);
  const check = async buyer => {
    const start = buyer.effects(), reserved = buyer.count('lane.reserveForPurchase');
    for (const [listing, newPurchase] of orders) {
      const refusal = await buyer.buy(listing, { newPurchase });
      assert.equal(refusal.code, 'purchase_wallet_blocked');
      assert.equal(refusal.details.blockingPurchaseId, first.id);
      assert.deepEqual(buyer.effects(), start);
      assert.equal(buyer.count('lane.reserveForPurchase'), reserved);
      assert.deepEqual((await buyer.saved(first.id)).debits, before.debits);
    }
  };
  await check(world);
  await world.close();
  const next = await createPayWorld(t, { home });
  await check(next);
  for (const [listingId, newPurchase] of orders) {
    const { json } = await runChild({ home, mode: 'buy', listingId, newPurchase });
    assert.equal(json.code, 'purchase_wallet_blocked');
    assert.equal(json.details.blockingPurchaseId, first.id);
    assert.deepEqual([json.pages, json.reservations, json.signatures, json.broadcasts], [0, 0, 0, 0]);
  }
  for (const status of ['payment_uncertain', 'superseded', 'payment_failed']) {
    next.db.prepare('UPDATE operations SET status = ? WHERE id = ?').run(status, first.id);
    const start = next.effects(), reads = next.count('reconciliation.recheckPayments');
    const active = status === 'payment_uncertain';
    const read = active ? 'reconciliation.recheckPayments' : 'readers.operationByKey';
    let stoppedAt;
    next.on(read, run => {
      stoppedAt = next.readers.operation(first.id).status;
      next.stop('closing');
      return run();
    });
    assert.equal((await next.buy()).code, 'writes_stopped');
    next.on(read, null);
    next.stop(null);
    assert.equal(stoppedAt, status);
    assert.equal(next.count('reconciliation.recheckPayments'), active ? reads + 1 : reads);
    assert.deepEqual(next.effects(), start);
    const saved = await next.saved(first.id);
    assert.deepEqual([saved.debits, saved.active, saved.approval2], [before.debits, first.id, before.approval2]);
  }
  await next.close();
  const reopened = await createPayWorld(t, { home });
  assert.equal(reopened.readers.operation(first.id).status, 'payment_failed');
  const held = await reopened.saved(first.id);
  assert.deepEqual([held.debits, held.active, held.approval2], [before.debits, first.id, before.approval2]);
});
