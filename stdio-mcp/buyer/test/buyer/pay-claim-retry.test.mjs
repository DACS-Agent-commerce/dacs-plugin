// A later step uses a fresh preview and the approval that is still open in this process.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { StatementSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAnchoredTemplate, createPayWorld, openFromTemplate, settle, START } from '../helpers/pay-world.mjs';

const { canReadIssuance } = await import('../../src/purchase-store.mjs');
const { OperationError } = await import('@kynesyslabs/dacs-client');
const { leaveRoom } = await import('./approval-archive-child.mjs');
const { SpendLedger } = await import('../../dist/spend.js');
const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
const { validateJournal } = await import('../../src/journal.mjs');
const { keptTexts, nameKept } = await import('../../src/outcomes.mjs');
const { projectSellerOutput } = await import('../../src/seller-output.mjs');
const slot = '2:payment', pages = ['pay-approval', 'payment'];
let template;
const refuse = code => { throw new OperationError(code, code); };

async function open(t, options) {
  const source = options?.startAt ? await createAnchoredTemplate(t, options) : await (template ??= createAnchoredTemplate(t));
  const { world: w, anchored } = await openFromTemplate(t, source, options);
  const { id } = anchored, start = w.effects();
  const effects = () => [w.rig.counts().signatures - start.signatures, w.node.broadcasts - start.broadcasts];
  const resume = () => settle(w.payDriver.resume({ purchaseId: id }));
  const saved = () => w.saved(id);
  const retained = () => w.rawGuard.retained({ purchaseId: id, approval: 2, kind: 'payment' });
  return { w, id, anchored, effects, resume, saved, retained };
}

function shown(view) {
  return projectSellerOutput('dacs_buy', nameKept(view, true), {
    ownTexts: ({ purchaseId, code, source }) => keptTexts(purchaseId, code, source),
  });
}

function checkRetry(view) {
  const result = shown(view);
  assert.deepEqual([result.outcome.class, result.outcome.retry, result.next, result.approvals[2]], ['unknown', 'resume', 'resume', 'open']);
  assert.equal(result.outcome.code, view.outcome.code);
  assert.match(result.message, /^The payment was not signed\. Nothing was paid to the seller\. Call dacs_buy again now with this purchaseId alone\./);
  assert.match(result.message, /still counts toward the daily limit/);
}

function checkUncertain(view) {
  const result = shown(view);
  assert.equal(result.outcome.class, 'unknown');
  assert.match(result.message, /unknown whether the payment was claimed/);
  assert.match(result.message, /The amount reserved for this payment counts toward your daily limit until midnight UTC\.$/);
  if (canReadIssuance) assert.match(result.message, /Do not pay again\. After the approval or purchase expires, call dacs_buy with this purchaseId alone to check whether the purchase can end\./);
  else assert.match(result.message, /dacs_purchase_status/);
  assert.doesNotMatch(result.message, /again now|not signed/);
}

function checkHeld({ w, effects }, state) {
  assert.deepEqual([state.entry.payment, state.slots[slot].writeState, state.approval2.closed, state.active, state.held],
    ['approved', 'approved', false, null, ['anchor', 'payment']]);
  assert.deepEqual([effects(), w.count('service.nativePaymentLane'), w.count('service.cancel')], [[0, 0], 0, 0]);
}

async function checkPaid({ w, effects, saved, resume }, attempts, shown = pages) {
  const state = await saved();
  assert.equal(state.entry.payment, 'done');
  assert.deepEqual([w.pages.map(page => page.kind), w.count('service.approve'), w.count('guard.claimPreparedWrite')], [shown, 1, attempts]);
  assert.deepEqual([w.count('wallet.preparePaidWrite'), w.count('guard.refreshPreparedWrite'), w.count('wallet.authorizePaidWrite')],
    [attempts, attempts - 1, attempts]);
  assert.deepEqual(effects(), [1, 1]);
  assert.equal((await resume()).value.status, 'settled_verified');
  assert.deepEqual([effects(), (await saved()).debits], [[1, 1], state.debits]);
}

// Refuse just one open of the real journal. The guard's next read uses the file again.
function refuseRead(t, w, skip = 0) {
  const original = fs.openSync;
  const mock = t.mock.method(fs, 'openSync', function (file, flags, ...rest) {
    if (file === w.journalFile && flags === 'r' && skip-- === 0) {
      restore();
      throw new Error('journal read');
    }
    return original(file, flags, ...rest);
  });
  function restore() { mock.mock.restore(); syncBuiltinESMExports(); }
  syncBuiltinESMExports();
  return restore;
}

// Each checkpoint is inside the guard, with the original lock, preview and permit.
function interrupt(t, { w, id }, at, codes) {
  w.on('guard.claimPreparedWrite', async (run, owner) => {
    const stopped = w.guards.effectsStopped;
    let checks = 0, update, restore;
    w.on('lane.egressAllowed', check => {
      checks++;
      if ((at === 'opening coverage' && checks === 1) || (at === 'coverage inside the save' && checks === 2)) refuse('purchase_reservation_invalid');
      if ((at === 'opening terms' && checks === 1) || (at === 'payment material' && checks === 2)) {
        const failed = t.mock.method(StatementSync.prototype, 'get', () => refuse('unavailable'), { times: 1 });
        restore = () => failed.mock.restore();
      }
      return check();
    });
    w.guards.effectsStopped = () => {
      w.guards.effectsStopped = stopped;
      if (at === 'network') refuse('rpc_unavailable');
      if (at === 'revision') update = w.journal.updateUnderOwner(owner, () => {});
      if (at === 'journal before the save') restore = refuseRead(t, w);
      return stopped();
    };
    try {
      if (at === 'archive read') restore = refuseRead(t, w);
      if (at === 'withheld orders') {
        await w.journal.updateUnderOwner(owner, doc => {
          const { originalRequestHash } = doc.useIntents[id]['1:anchor-create'];
          doc.withheldOrders = [{ purchaseId: id, originalRequestHash, artifactHash: 'a'.repeat(64), closedRevision: doc.revision, contested: false }];
        });
        restore = refuseRead(t, w, 1);
      }
      if (at === 'room for the result') await leaveRoom(w.journal, owner, id, { bound: 'file', short: 1, issued: true });
      return await run();
    } catch (error) {
      codes.push(error.code);
      throw error;
    } finally {
      restore?.();
      w.guards.effectsStopped = stopped;
      w.on('lane.egressAllowed');
      if (update) await update;
      if (at === 'withheld orders') await w.journal.updateUnderOwner(owner, doc => { delete doc.withheldOrders; });
      if (at === 'room for the result') await w.journal.updateUnderOwner(owner, doc => {
        doc.reservations = doc.reservations.filter(row => row.purchaseId !== 'filler');
      });
    }
  });
}

for (const [at, code] of [
  ['opening coverage', 'purchase_reservation_invalid'],
  ['opening terms', 'approval_material_invalid'],
  ['archive read', 'purchase_journal_unreadable'],
  ['withheld orders', 'purchase_journal_unreadable'],
  ['network', 'rpc_unavailable'],
  ['journal before the save', 'purchase_journal_unreadable'],
  ['coverage inside the save', 'purchase_reservation_invalid'],
  ['revision', 'purchase_journal_conflict'],
  ['payment material', 'approval_material_invalid'],
  ['room for the result', 'purchase_history_full'],
]) {
  test('one payment on a fresh preview after a claim pauses at ' + at, async t => {
    const run = await open(t), { w, anchored, saved, resume, retained } = run, codes = [];
    interrupt(t, run, at, codes);
    const first = await w.pay(anchored);
    w.on('guard.claimPreparedWrite');
    assert.deepEqual(codes, [code]);
    assert.equal(first.code, null, first.message);
    checkHeld(run, await saved());
    assert.equal((await retained()).claimTried, undefined);
    assert.equal((await resume()).value.status, 'settled_verified');
    await checkPaid(run, 2);
    checkRetry(first.value);
  });
}

test('a fresh claim after a proven withdrawal has its own readback', async t => {
  const run = await open(t), { w, id, anchored, effects, saved, resume, retained } = run, codes = [];
  let attempts = 0, after;
  w.on('wallet.request', async (request, input) => {
    if (input.method !== 'sendTransaction' || attempts++) return request();
    w.node.height++;
    w.node.networkFee++;
    try { return await request(); } finally { w.node.networkFee--; }
  });
  w.on('guard.withdrawPreparedWrite', async withdraw => {
    const result = await withdraw();
    after = w.rawGuard.paymentClaimFailure(id);
    interrupt(t, run, 'network', codes);
    return result;
  });
  const first = await w.pay(anchored);
  w.on('guard.claimPreparedWrite');
  assert.deepEqual([attempts, after, codes, w.count('guard.withdrawPreparedWrite'), w.count('guard.refreshPreparedWrite')], [1, null, ['rpc_unavailable'], 1, 1]);
  assert.deepEqual([w.count('guard.claimPreparedWrite'), w.count('wallet.authorizePaidWrite'), effects()], [2, 2, [0, 0]]);
  const before = await saved();
  assert.deepEqual([before.entry.payment, before.slots[slot].writeState, before.held], ['approved', 'approved', ['anchor', 'payment']]);
  assert.equal((await retained()).claimTried, undefined);
  assert.equal(w.readers.operation(id).state.protocol.nativePaymentLaneIssued, true);
  assert.match(shown(first.value).message, /dacs_buy.*purchaseId alone.*check/i);
  assert.doesNotMatch(first.value.message, /again now/);
  assert.equal((await resume()).value.outcome.class, 'unknown');
  assert.deepEqual([w.count('service.nativePaymentLane'), w.count('service.cancel'), effects(), (await saved()).debits], [1, 0, [0, 0], before.debits]);
});

async function paused(t, options) {
  const run = await open(t, options), { w, anchored, saved } = run, codes = [];
  interrupt(t, run, 'network', codes);
  await w.pay(anchored);
  w.on('guard.claimPreparedWrite');
  assert.deepEqual(codes, ['rpc_unavailable']);
  checkHeld(run, await saved());
  return run;
}

test('two separate network checks can pause before one payment', async t => {
  const run = await paused(t), { w, saved, resume } = run, codes = [], before = await saved();
  interrupt(t, run, 'network', codes);
  await resume();
  w.on('guard.claimPreparedWrite');
  assert.deepEqual(codes, ['rpc_unavailable']);
  checkHeld(run, await saved());
  assert.deepEqual((await saved()).debits, before.debits);
  assert.equal((await resume()).value.status, 'settled_verified');
  await checkPaid(run, 3);
});

test('simultaneous continuations share one payment at the new height', async t => {
  const run = await paused(t), { w, resume } = run;
  const height = ++w.node.height;
  const answers = await Promise.all([resume(), resume()]);
  assert.deepEqual(answers.map(reply => reply.value.status), ['settled_verified', 'settled_verified']);
  assert.equal(w.node.included.at(-1).signed.content.reference_block, height);
  await checkPaid(run, 2);
});

test('a different process observes the saved handoff and leaves the original approval with its process', async t => {
  const run = await paused(t), { w, id, anchored, resume, saved } = run, before = await saved();
  const child = fileURLToPath(new URL('../helpers/pay-child.mjs', import.meta.url));
  const answer = JSON.parse(execFileSync(process.execPath, [child, JSON.stringify({
    mode: 'pay', home: w.home, purchaseId: id, priceOs: String(anchored.priceOs), deadlineAt: anchored.deadlineAt,
  })], { timeout: 60_000, killSignal: 'SIGKILL', encoding: 'utf8' }));
  assert.deepEqual([answer.payPages, answer.signatures, answer.broadcasts], [0, 0, 0]);
  assert.deepEqual((await saved()).debits, before.debits);
  checkHeld(run, await saved());
  assert.equal((await resume()).value.status, 'settled_verified');
  await checkPaid(run, 2);
});

for (const reason of ['kill', 'plugin_held']) {
  test('a continuation waits while writes are stopped by ' + reason, async t => {
    const run = await paused(t), { w, resume, saved } = run, before = await saved();
    w.stop(reason);
    const reply = await resume();
    assert.equal(reply.code ?? reply.value.outcome.code, 'writes_stopped');
    w.stop(null);
    checkHeld(run, await saved());
    assert.deepEqual((await saved()).debits, before.debits);
    assert.equal((await resume()).value.status, 'settled_verified');
    await checkPaid(run, 2);
  });
}

test('a new fee requires its own page before a later step can claim', async t => {
  const run = await paused(t), { w, resume } = run;
  w.node.height++;
  w.node.networkFee++;
  assert.equal((await resume()).value.status, 'settled_verified');
  await checkPaid(run, 2, [...pages, 'payment']);
});

test('a continuation checks the current daily limit before taking a fresh permit', async t => {
  const run = await paused(t), { w, resume, saved } = run, before = await saved();
  const limits = new SpendLedger(join(w.home, 'state'), 1n << 62n, () => new Date(w.clock.now()));
  limits.setUserLimit(1n);
  const reply = await resume();
  assert.equal(reply.code ?? reply.value.outcome.code, 'purchase_budget_cap_exceeded');
  checkHeld(run, await saved());
  assert.deepEqual((await saved()).debits, before.debits);
  limits.setUserLimit(1000_000_000_000n);
  assert.equal((await resume()).value.status, 'settled_verified');
  await checkPaid(run, 2);
});

test('the payment stays covered through the change of UTC day', async t => {
  const run = await paused(t, { startAt: START + 12 * 3_600_000 - 60_000 }), { w, resume, saved } = run;
  const before = await saved();
  w.advance(90_000);
  let held;
  w.on('guard.claimPreparedWrite', claim => {
    held = w.ledger.keyedAll().filter(row => !row.released);
    return claim();
  });
  assert.equal((await resume()).value.status, 'settled_verified');
  assert.deepEqual(held.map(row => row.stage).sort(), ['anchor', 'payment']);
  assert.notEqual(held.find(row => row.stage === 'payment').day, before.debits.find(row => row.stage === 'payment').day);
  await checkPaid(run, 2);
});

test('an expired approval ends once on saved cancellation with no payment', async t => {
  const run = await paused(t), { w, effects, resume, saved, id } = run;
  w.advance(6 * 60_000);
  const { value } = await resume(), ended = await saved();
  assert.deepEqual([value.outcome.code, w.readers.operation(id).status, ended.held], ['order_recorded_never_paid', 'cancelled', ['anchor']]);
  assert.equal((await resume()).value.outcome.code, 'order_recorded_never_paid');
  assert.deepEqual([w.count('guard.claimPreparedWrite'), w.count('service.cancel'), effects(), (await saved()).debits], [1, 1, [0, 0], ended.debits]);
});

// Change only the evidence available during the guard's readback, then restore the file.
for (const at of ['owner', 'read', 'revision', 'active purchase', 'entry', 'slot', 'preview']) {
  test('the original claim stays held without matching evidence for the ' + at, async t => {
    const run = await open(t), { w, id, anchored, saved, resume, retained } = run;
    let observed = false;
    w.on('guard.claimPreparedWrite', async (claim, owner) => {
      const stopped = w.guards.effectsStopped, original = fs.readFileSync(w.journalFile);
      const lock = w.keystorePath + '.purchase-lock';
      let restore;
      w.guards.effectsStopped = () => {
        w.guards.effectsStopped = stopped;
        if (at === 'owner') {
          fs.renameSync(lock, lock + '.aside');
          restore = () => fs.renameSync(lock + '.aside', lock);
          observed = !w.journal.isLive(owner);
        } else if (at === 'read') {
          restore = refuseRead(t, w);
          observed = true;
        } else {
          const doc = JSON.parse(original), kept = doc.useIntents[id][slot];
          if (at === 'revision') doc.revision++;
          if (at === 'active purchase') doc.active = id;
          if (at === 'entry') doc.entries[id].payment = 'failed';
          if (at === 'slot') kept.writeState = 'issued';
          if (at === 'preview') {
            const request = JSON.parse(kept.request);
            request.content.content.evidence += ' changed';
            kept.request = canonicalize(request);
            kept.requestHash = sha256Hex(kept.request);
          }
          validateJournal(doc);
          fs.writeFileSync(w.journalFile, JSON.stringify(doc));
          restore = () => fs.writeFileSync(w.journalFile, original);
          observed = true;
        }
        refuse('rpc_unavailable');
      };
      try { return await claim(); } finally { restore?.(); w.guards.effectsStopped = stopped; }
    });
    const first = await w.pay(anchored);
    w.on('guard.claimPreparedWrite');
    assert.equal(observed, true);
    assert.equal(first.value.outcome.class, 'unknown');
    const before = await saved();
    checkHeld(run, before);
    assert.equal((await retained()).claimTried, true);
    const next = await resume();
    assert.equal(next.value.outcome.class, 'unknown');
    checkHeld(run, await saved());
    checkUncertain(first.value);
    checkUncertain(next.value);
    assert.deepEqual([(await saved()).debits, w.count('guard.claimPreparedWrite')], [before.debits, 1]);
  });
}

for (const at of ['file sync', 'directory sync', 'answer']) {
  test('a claim stays held when its save has no confirmed ' + at, async t => {
    const run = await open(t), { w, id, anchored, saved, effects, resume } = run;
    let interrupted = false;
    w.on('guard.claimPreparedWrite', async claim => {
      if (at === 'answer') {
        await claim();
        interrupted = true;
        refuse('rpc_unavailable');
      }
      const sync = fs.fsyncSync;
      const mocked = t.mock.method(fs, 'fsyncSync', fd => {
        if (!interrupted && fs.fstatSync(fd).isDirectory() === (at === 'directory sync')) {
          interrupted = true;
          refuse('rpc_unavailable');
        }
        return sync(fd);
      });
      syncBuiltinESMExports();
      try { return await claim(); } finally { mocked.mock.restore(); syncBuiltinESMExports(); }
    });
    w.on('guard.withdrawPreparedWrite', () => refuse('approval_write_unproven'));
    const first = await w.pay(anchored);
    w.on('guard.claimPreparedWrite');
    assert.equal(interrupted, true);
    const before = await saved(), issued = at !== 'file sync', state = issued ? 'issued' : 'approved';
    assert.deepEqual([before.entry.payment, before.slots[slot].writeState, before.active, before.held], [state, state, issued ? id : null, ['anchor', 'payment']]);
    const next = await resume();
    assert.equal(next.value.outcome.class, 'unknown');
    if (issued) {
      for (const view of [first.value, next.value]) {
        assert.doesNotMatch(view.message ?? '', /again now|not signed/);
        const result = shown(view);
        assert.equal(result.outcome.class, 'unknown');
        assert.match(result.message, /payment outcome is unknown.*check the saved result.*Do not pay again/);
        assert.match(result.message, /counts toward your daily limit until midnight UTC/);
      }
    } else {
      checkUncertain(first.value);
      checkUncertain(next.value);
    }
    const counts = async () => [w.count('guard.claimPreparedWrite'), w.count('service.cancel'), effects(), (await saved()).debits];
    assert.deepEqual(await counts(), [1, 0, [0, 0], before.debits]);
    if (!issued) {
      w.advance(6 * 60_000);
      const after = (await resume()).value;
      if (canReadIssuance) {
        const ended = await saved();
        assert.deepEqual([after.outcome.class, after.outcome.code, w.readers.operation(id).status, ended.approval2.closed, ended.held],
          ['readback-only', 'order_recorded_never_paid', 'cancelled', true, ['anchor']]);
        assert.equal((await resume()).value.outcome.code, 'order_recorded_never_paid');
        assert.deepEqual(await counts(), [1, 1, [0, 0], ended.debits]);
      } else {
        checkUncertain(after);
        assert.deepEqual(await counts(), [1, 0, [0, 0], before.debits]);
      }
    }
  });
}

test('a later step leaves an approved order record with its original step', async t => {
  const w = await createPayWorld(t);
  let current, opening, results;
  w.on('guard.beginStep', (begin, owner, input) => {
    opening = input;
    current = begin();
    return current;
  });
  w.on('guard.claimPreparedWrite', async (claim, owner, input) => {
    const stopped = w.guards.effectsStopped;
    w.guards.effectsStopped = () => refuse('rpc_unavailable');
    const first = await settle(claim());
    w.guards.effectsStopped = stopped;
    current.end();
    const next = w.rawGuard.beginStep(owner, opening);
    try {
      const write = w.argsOf('guard.recordPreparedWrite').at(-1)[1];
      const refresh = await settle(w.rawGuard.refreshPreparedWrite(owner, write));
      const again = await settle(w.rawGuard.claimPreparedWrite(owner, input));
      const saved = w.journal.approvalView(owner).useIntents[input.purchaseId]['1:anchor-create'];
      results = [input.kind, first.code, refresh.code, again.code, saved.writeState, w.ledger.keyedAll().filter(row => !row.released).length];
    } finally { next.end(); }
    throw first.error;
  });
  await w.buy();
  assert.deepEqual(results, ['anchor-create', 'rpc_unavailable', 'approval_write_spent', 'approval_write_spent', 'approved', 2]);
  assert.deepEqual([w.rig.counts().signatures, w.node.broadcasts], [0, 0]);
});
