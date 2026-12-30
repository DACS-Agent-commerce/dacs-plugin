// What a restart keeps of a purchase, what the first run after it finishes or holds, and what a repair of one purchase leaves alone.
// Every restart reopens the same files with new handles. No key, network or node.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs, {readFileSync, unlinkSync, writeFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {dirname, join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {ceiling, code, HOUR, inScope, PRICE, SENT, STAGES, STORAGE, world} from './reconcile-fixture.mjs';
import {pay as payAndReadBack, setStage} from './purchase-world.mjs';

const {PURCHASE_HANDOFF_TTL_MS} = await import('../../src/purchase-store.mjs');
const withheld = code('purchase_budget_reconciliation_required'), held = code('purchase_journal_active_holder_invalid'), stopped = code('stopped');
const PAYMENT_OPEN = 'payment-readback-unavailable', ANCHOR_OPEN = 'anchor-readback-unavailable', UNMATCHED = 'unmatched-reservation';
const full = {anchor: ceiling + STORAGE, payment: PRICE + ceiling}, stop = () => { throw Object.assign(Error('stopped'), {code: 'stopped'}); };
const TOKEN_ACTIONS = [.../const TOKEN_ACTIONS = [^;]*;/.exec(readFileSync(new URL('./purchases.mjs', import.meta.resolve('@kynesyslabs/dacs-client')), 'utf8'))[0]
  .matchAll(/'([^']+)'/g)].map(([, name]) => name);
/** What each action that takes the handoff value answers: `open`, or the code of its refusal. */
async function actions(w, id) {
  const token = w.readers.token(id), answers = {};
  for (const name of TOKEN_ACTIONS) answers[name] = await w.service[name]({operationId: id, token}).then(() => 'open', error => error.code);
  return answers;
}
const effects = w => structuredClone([w.transport, w.counts, w.seller.calls]);
/** All rows of one purchase in both files. */
const rowsOf = (w, id) => { const {reservations, settlementIntents = [], moves = [], entries} = w.saved(), own = row => row.purchaseId === id || row.key.includes(id); return [reservations.filter(own), settlementIntents.filter(own), moves.filter(own), entries[id], w.record(id, 'anchor'), w.record(id, 'payment')]; };

/** The next call of one node:fs function whose arguments `match` fails before it does anything. */
function failOnce(name, match) {
  const real = fs[name], restore = () => { fs[name] = real; syncBuiltinESMExports(); };
  fs[name] = (...args) => { if (!match(...args)) return real(...args); restore(); throw Object.assign(Error('stopped'), {code: 'EIO'}); };
  syncBuiltinESMExports();
  return restore;
}

test('a payment still settles after the handoff of its purchase has ended', async t => {
  assert.equal(PURCHASE_HANDOFF_TTL_MS, 86_400_000);
  assert.equal(TOKEN_ACTIONS.length, 17);
  assert.ok(TOKEN_ACTIONS.includes('acknowledgePaidOrders'));
  // The client never saw the wallet guard released, so it ends the handoff at 24 hours. The journal knows that the payment was issued.
  const w = await world(t), id = await w.buy('one');
  await w.pay(id, {guard: false});
  w.clock.offset += 25 * HOUR;
  await w.start();
  const before = effects(w), rows = w.clientRows(id);
  assert.deepEqual(await actions(w, id), Object.fromEntries(TOKEN_ACTIONS.map(name => [name, 'not_found'])));
  w.answer = w.verified;
  await w.run();
  assert.deepEqual([w.entry(id).payment, w.record(id, 'payment').settlements.length, w.charged(id, 'payment')], ['done', 1, full.payment]);
  assert.deepEqual([effects(w), w.clientRows(id)], [before, rows]);

  // A reported payment is read back through the client itself.
  const real = await world(t), paid = await real.buy('one'), hash = await real.pay(paid);
  assert.equal(real.readers.operation(paid).status, 'broadcast_reported');
  real.clock.offset += 25 * HOUR;
  await real.start();
  await real.land(paid, hash);
  const kept = [effects(real), real.clientRows(paid)];
  await real.run();
  assert.equal(real.entry(paid).payment, 'done');
  assert.deepEqual([effects(real), real.clientRows(paid)], kept);
  assert.deepEqual(real.seller.calls, {});
});

test('one missing answer holds its own purchase and settles the other', async t => {
  const w = await world(t), a = await w.buy('a'), b = await w.buy('b');
  // One wallet has one issued payment, so the other one is known from the wallet's own records alone.
  await w.bind(a, 'payment');
  await w.records(a, 'payment', SENT, {named: true});
  await w.pay(b, {reported: false});
  await w.start();
  w.answer = asked => asked === a ? w.unavailable(a) : w.verified(b);
  await w.run();
  assert.deepEqual([w.gate(), w.gate(a), w.charged(a, 'payment'), w.record(a, 'payment').settlements], [PAYMENT_OPEN, PAYMENT_OPEN, full.payment, []]);
  assert.deepEqual([w.gate(b), w.entry(b).payment, w.record(b, 'payment').settlements.length], ['open', 'done', 1]);
});

test('every stage of a paid purchase opens again after a clean restart, a finished one does not, and no secret reaches a file or an error', async t => {
  const w = await world(t), id = await w.buy('one'), token = w.readers.token(id), secrets = [token, Buffer.from(w.store.db.prepare('SELECT handoff_secret AS secret FROM stdio_store_identity').get().secret).toString('hex')];
  assert.equal((await payAndReadBack(w, id)).operation.status, 'settled_verified');
  const {counts, seller} = w, signatures = counts.signatures;
  // Setup: no client call reaches these stages without a seller that delivers.
  for (const [stage, more] of [['payment-evidenced'], ['delivery-ready', {delivery: {evidenceHold: {reason: 'setup'}}}], ['delivery-ready', {delivery: {}}], ['delivered'], ['awaiting-countersignature'],
    ['completed', {bundle: {buyerCopyReadBack: false}}]]) {
    setStage(w, id, stage, more);
    await w.start();
    const again = w.readers.token(id);
    let operation;
    assert.doesNotThrow(() => { operation = w.service.portalOperation(id, again); }, stage);
    assert.deepEqual([operation.id, operation.status, operation.state.protocol.stage], [id, 'settled_verified', stage]);
    // Until the buyer's copy is read back, the client shows a completed purchase as one that still waits.
    assert.equal(w.service.portalEvidence(id, again).protocol.stage, stage === 'completed' ? 'awaiting-countersignature' : stage);
    // The recheck passes the check of the handoff value for this purchase. It has nothing to ask the seller from a stage set here.
    assert.equal((await w.service.protocolRecheck({operationId: id, token: again})).operation.id, id, stage);
  }
  setStage(w, id, 'completed', {bundle: {buyerCopyReadBack: true}});
  await w.start();
  const before = [w.bytes(), w.clientRows(id)];
  for (const name of ['portalOperation', 'portalEvidence']) assert.throws(() => w.service[name](id, token), {code: 'not_found', message: 'unknown or invalid approval link'});
  assert.deepEqual([w.bytes(), w.clientRows(id)], before);
  assert.deepEqual([counts.signatures, seller.calls], [signatures, {}]);

  // The evidence object of the real wallet takes the records by name only, and none of its errors shows a secret.
  await inScope(w, id, 'payment', async ({readChecked}) => {
    const records = await readChecked();
    for (const [run, expected] of [[() => w.evidence.acceptRevocation(w.binding(id, 'payment'), records), 'purchase_revocation_unproven'],
      [() => w.evidence.acceptPassiveResult({binding: w.binding(id, 'payment'), result: w.verified(id)}), 'purchase_passive_result_rejected']])
      assert.throws(run, error => { assert.equal(error.code, expected); assert.ok(secrets.every(secret => !`${error.stack}${JSON.stringify(error)}`.includes(secret))); return true; });
  });
  await w.run();
  for (const secret of secrets) assert.ok(w.bytes().every(text => !text.includes(secret)));
});

test('a payment that is not bound yet is no unknown settlement, and a cancel before it keeps its charge', async t => {
  const w = await world(t), id = await w.buy('one');
  for (const cancelled of [false, true]) {
    if (cancelled) assert.equal((await w.service.cancel({accountId: w.accountId, operationId: id})).cancelled, true);
    await w.start();
    const before = w.bytes();
    await assert.doesNotReject(w.run(), 'a payment that is not bound yet is no unknown settlement');
    assert.deepEqual([w.gate(), w.gate(id), w.bytes(), w.charged(id, 'payment'), w.record(id, 'payment').settlements], ['open', 'open', before, full.payment, []], `cancelled: ${cancelled}`);
  }
});

test('a settled payment reads back the same from a second state directory, and its sent anchor still holds the purchase', async t => {
  const w = await world(t), id = await w.buy('one', {anchor: SENT}), hash = await w.pay(id);
  await w.land(id, hash);
  await w.start();
  await w.run();
  const record = w.record(id, 'payment'), before = [w.bytes(), effects(w)];
  assert.deepEqual([record.released, record.remaining, w.entry(id).payment], [true, {priceOs: PRICE, networkFeeOs: ceiling, storageFeeOs: 0n}, 'done']);
  for (const stateDir of ['second', 'state']) {
    await w.start(stateDir);
    await w.run();
    assert.deepEqual([[w.bytes(), effects(w)], w.record(id, 'payment')], [before, record], stateDir);
    assert.deepEqual([w.gate(id), w.gate(), w.charged(id, 'anchor')], [ANCHOR_OPEN, ANCHOR_OPEN, full.anchor], stateDir);
  }
});

test('a restart never releases an issued payment', async t => {
  const w = await world(t), other = await w.buy('other', {bindAnchor: false}), id = await w.buy('one');
  await w.pay(id);
  const binding = w.binding(id, 'payment'), old = await inScope(w, id, 'payment', () => w.evidence.acceptPassiveResult(w.verified(id), binding));
  w.answer = w.unavailable;
  const before = w.bytes(), {revision} = w.saved();
  for (let time = 0; time < 3; time++) for (const stateDir of ['second', 'state']) {
    await w.start(stateDir);
    await w.run();
    const release = owner => w.journal.releaseIssuedPayment(owner, {purchaseId: id, to: 'done', expectedRevision: revision, isProven: () => w.evidence.isVerifiedEvidence(old, binding)});
    await assert.rejects(w.locked(release), held);
    await inScope(w, id, 'payment', (history, owner) => assert.rejects(release(owner), held));
    await assert.rejects(w.setPayment(other, 'issued'), held);
    assert.deepEqual([w.gate(id), w.bytes(), w.charged(id, 'payment')], [PAYMENT_OPEN, before, full.payment]);
  }
});

test('a run that stopped between the settlement and the release finishes it once', async t => {
  const cuts = {
    'before the release': stop,
    'inside the release write': w => failOnce('renameSync', (from, to) => to === w.journalFile),
    // The new file is in place, but its directory is not synced: the write is uncertain.
    'after the release write': () => { let synced = 0; return failOnce('fsyncSync', () => ++synced === 2); },
  };
  for (const [name, cut] of Object.entries(cuts)) {
    const w = await world(t), id = await w.buy('one'), hash = await w.pay(id);
    let restore = () => {};
    await w.land(id, hash);
    await w.start('state', {lane: lane => ({async settleStage(...args) { const settled = await lane.settleStage(...args); restore = cut(w) ?? restore; return settled; }})});
    await assert.rejects(w.run(), name);
    restore();
    assert.equal(w.gate(id), 'run-incomplete', name);
    const [first] = w.record(id, 'payment').settlements, landed = name === 'after the release write';
    assert.deepEqual([w.entry(id).payment, w.intents(id).map(row => [row.settlementId, row.state])], [landed ? 'done' : 'issued', [[first.id, 'done']]], name);
    // The client's history has grown, so a new decision would have another ID. The stored one is used again.
    w.ops().record(id, 'setup', {});
    await w.start();
    const {revision} = w.saved(), [ledger] = w.bytes();
    for (let time = 0; time < 2; time++) {
      await assert.doesNotReject(w.run(), `${name}: the stored settlement is used again`);
      assert.deepEqual([w.gate(), w.entry(id).payment, w.saved().revision - revision, w.bytes()[0] === ledger], ['open', 'done', landed ? 0 : 1, true], name);
      assert.deepEqual([w.record(id, 'payment').settlements.map(row => row.id), w.intents(id).length], [[first.id], 1], name);
    }
  }
});

test("repairing one purchase's move never holds another", async t => {
  const w = await world(t), a = await w.buy('a'), move = moveId => w.locked(owner => w.lanes.rolloverIfDue(owner, {purchaseId: a, moveId}));
  w.clock.offset += 24 * HOUR;
  w.ledger.rollover = stop;
  await assert.rejects(move('day-two'), stopped);
  assert.deepEqual(w.saved().moves.map(row => row.state), ['open', 'open']);
  await w.start();
  await w.run();
  assert.deepEqual([w.reconciliation.heldStep(a), w.gate()], [UNMATCHED, UNMATCHED]);

  // Another purchase in the same process: its anchor is sent and it is paid.
  const b = await w.buy('b', {anchor: SENT}), hash = await w.pay(b);
  await w.land(b, hash);
  await w.run({purchaseId: b});
  assert.deepEqual([w.gate(b), w.entry(b).payment], ['open', 'done']);
  const before = w.bytes(), rows = rowsOf(w, b), sent = effects(w), charged = () => STAGES.map(stage => w.charged(a, stage)), total = charged();
  assert.equal(await w.run({purchaseId: a}), undefined);
  assert.deepEqual([w.gate(a), w.gate(b), w.bytes()], [UNMATCHED, 'open', before], 'before the repair');
  await assert.rejects(move('another-move'), withheld);
  assert.deepEqual(w.bytes(), before, 'another move writes nothing');

  await move('day-two');
  assert.equal(w.reconciliation.heldStep(a), UNMATCHED, 'the repair alone opens nothing');
  w.seen.length = 0;
  assert.equal(await w.run({purchaseId: a}), undefined);
  assert.deepEqual([w.reconciliation.heldStep(a), w.gate(a), w.gate(b), w.gate()], [null, 'open', 'open', 'open']);
  assert.deepEqual([charged(), effects(w), rowsOf(w, b)], [total, sent, rows]);
  assert.deepEqual(w.seen.filter(([, id]) => id !== a), []);
});

test('a repaired purchase whose anchor may have been sent before the start stays held', async t => {
  const w = await world(t), id = await w.buy('one', {anchor: SENT}), move = () => w.locked(owner => w.lanes.rolloverIfDue(owner, {purchaseId: id, moveId: 'day-two'}));
  w.clock.offset += 24 * HOUR;
  w.ledger.rollover = stop;
  await assert.rejects(move(), stopped);
  await w.start();
  await w.run();
  assert.equal(w.gate(id), UNMATCHED);
  await move();
  assert.equal(await w.run({purchaseId: id}), undefined);
  assert.deepEqual([w.gate(id), w.charged(id, 'anchor')], [ANCHOR_OPEN, full.anchor]);
});

test('a stop between the intent and the claim holds nothing after the restart, and a cancel then frees the order record once', async t => {
  /** A Start whose client stopped with this intent. The journal kept the request and did not claim it. */
  async function stoppedStart(intent) {
    const w = await world(t), id = await w.buy('one', {intent, slot: 'approved', committed: false});
    await w.edit(document => { document.entries[id].agreementAnchor = 'approved'; });
    return {w, id, before: w.bytes()};
  }
  const {w, id, before} = await stoppedStart('unclaimed'), sent = effects(w);
  await w.start();
  await w.run();
  // An open purchase settles nothing. Its order record was not handed over, so nothing holds it either.
  assert.deepEqual([w.gate(), w.gate(id), w.bytes(), w.charged(id, 'anchor')], ['open', 'open', before, full.anchor]);
  assert.equal((await w.service.cancel({accountId: w.accountId, operationId: id})).cancelled, true);
  assert.equal(await w.run({purchaseId: id}), undefined);
  const after = w.bytes();
  assert.deepEqual([w.gate(id), w.charged(id, 'anchor'), w.charged(id, 'payment'), w.record(id, 'anchor').settlements.length], ['open', 0n, full.payment, 1]);
  w.dropIntent(id);
  await w.start();
  await w.run();
  assert.deepEqual([w.gate(), w.bytes(), effects(w)], ['open', after, sent]);

  // The same stop directly after the claim: the order record may have been handed over, so the cancel frees nothing.
  const late = await stoppedStart(true);
  await late.w.start();
  await late.w.run();
  assert.equal(late.w.gate(late.id), ANCHOR_OPEN);
  assert.equal((await late.w.service.cancel({accountId: late.w.accountId, operationId: late.id})).cancelled, true);
  await late.w.run();
  assert.deepEqual([late.w.gate(late.id), late.w.bytes(), late.w.charged(late.id, 'anchor')], [ANCHOR_OPEN, late.before, full.anchor]);
});

test('a run for one purchase adds no hold for an anchor this process sent, and lifts none from before', async t => {
  const w = await world(t), before = await w.buy('before', {anchor: SENT});
  await w.start();
  await w.run();
  assert.equal(w.gate(before), ANCHOR_OPEN);
  const now = await w.buy('now', {anchor: SENT}), files = w.bytes();
  for (let time = 0; time < 2; time++) {
    assert.deepEqual([await w.run({purchaseId: now}), await w.run({purchaseId: before})], [undefined, undefined]);
    assert.deepEqual([w.gate(now), w.gate(before), w.charged(now, 'anchor'), w.charged(before, 'anchor'), w.bytes()], ['open', ANCHOR_OPEN, full.anchor, full.anchor, files]);
  }
});

const worker = fileURLToPath(new URL('./unsent-worker.mjs', import.meta.url));
/** A purchase that ended before its anchor was tried, with `bindAnchor` after the anchor was bound. `release` asks the real lane to free both stages. */
async function unsent(t, {bindAnchor = false} = {}) {
  const w = await world(t), id = await w.buy('ended', {committed: false, bindAnchor});
  await w.edit(document => { document.entries[id].agreementAnchor = 'approved'; });
  assert.equal((await w.service.cancel({accountId: w.accountId, operationId: id})).cancelled, true);
  const {revision} = w.saved();
  w.unsent = asked => ({operation: w.readers.operation(asked), history: w.readers.history(asked), approval1: {purchaseId: asked, operationId: asked, closed: true, revision}});
  const request = {purchaseId: id, operationId: id, bindingClosedRevision: revision};
  /** Closes this process's store and asks a child process for the release, which SIGKILL ends at `cut`. The lock file it leaves is removed by hand. */
  function killedAt(cut) {
    const folder = dirname(w.keystoreRealPath);
    writeFileSync(join(folder, 'start-proof.json'), JSON.stringify(w.unsent(id)));
    w.close();
    const child = spawnSync(process.execPath, [worker, dirname(w.ledgerFile), cut, JSON.stringify(request), w.keystoreRealPath, String(w.clock.now())], {encoding: 'utf8', timeout: 30_000});
    assert.deepEqual([child.signal, child.status], ['SIGKILL', null], child.stderr);
    unlinkSync(`${w.keystoreRealPath}.purchase-lock`);
  }
  return {w, id, killedAt, release: () => w.locked(owner => w.lanes.releaseUnsentStart(owner, request))};
}

test('a run for one purchase leaves the half-finished release of an unsent Start to its repeat', async t => {
  const {w, id, release} = await unsent(t, {bindAnchor: true}), {settle} = w.ledger, settlements = () => STAGES.map(stage => w.record(id, stage).settlements.length);
  // The ledger settled both stages, and the stop came before the journal marked their rows done.
  let settled = 0;
  w.ledger.settle = (...args) => { settle.apply(w.ledger, args); if (++settled === 2) stop(); };
  await assert.rejects(release());
  await w.start();
  await w.run();
  const before = w.bytes(), states = () => w.intents(id).map(row => row.state);
  assert.deepEqual([w.gate(id), w.spent(), settlements(), states()], [UNMATCHED, 0n, [1, 1], ['open', 'open']]);
  await assert.doesNotReject(w.run({purchaseId: id}), 'the open rows are not settled again');
  assert.deepEqual([w.gate(id), w.bytes()], [UNMATCHED, before]);
  await release();
  assert.equal(await w.run({purchaseId: id}), undefined);
  assert.deepEqual([w.gate(id), w.spent(), settlements(), states()], ['open', 0n, [1, 1], ['done', 'done']]);
});

test('an unsent Start whose order record a restart revoked gets its payment back once from the repeat of its release', async t => {
  // The repeat runs through, or a process is killed in it after its row is saved or after the ledger took it.
  for (const cut of [null, 'intents', 'anchor']) {
    const {w, id, killedAt, release} = await unsent(t, {bindAnchor: true}), next = await w.buy('next'), charged = () => STAGES.map(stage => w.charged(id, stage));
    await w.start();
    await w.run();
    const [{id: revoked}] = w.record(id, 'anchor').settlements;
    assert.deepEqual([w.gate(id), charged(), w.intents(id).map(row => [row.settlementId, row.state])], ['open', [0n, full.payment], [[revoked, 'done']]], cut);
    if (cut) {
      killedAt(cut);
      await w.start();
      const before = w.bytes();
      await w.run();
      assert.deepEqual([w.gate(id), w.gate(next), charged(), w.bytes()], [UNMATCHED, 'open', [0n, cut === 'intents' ? full.payment : 0n], before], cut);
    }
    await release();
    const freed = w.bytes();
    for (const again of [false, true]) {
      if (again) {
        await w.start();
        await w.run();
      }
      await release();
      assert.equal(await w.run({purchaseId: id}), undefined);
      assert.deepEqual([w.gate(id), w.gate(next), charged(), w.record(id, 'anchor').settlements.map(row => row.id), w.record(id, 'payment').settlements.length, w.intents(id).map(row => row.state), w.bytes()],
        ['open', 'open', [0n, 0n], [revoked], 1, ['done', 'done'], freed], `${cut}, after a restart: ${again}`);
    }
    assert.equal(w.spent(), full.anchor + full.payment, 'the other purchase keeps its own');
  }
});

test('the payment of an unsent Start stays reserved while the ledger still counts its revoked order record', async t => {
  const {w, id, release} = await unsent(t, {bindAnchor: true});
  await w.start();
  await w.run();
  const {keyedAll} = w.ledger, before = w.bytes(), isAnchor = row => row.purchaseId === id && row.stage === 'anchor';
  w.ledger.keyedAll = () => keyedAll.call(w.ledger).map(row => isAnchor(row) ? {...row, released: false} : row);
  await assert.rejects(release(), {code: 'purchase_release_unproven'});
  assert.deepEqual([w.charged(id, 'payment'), w.bytes()], [full.payment, before]);
  w.ledger.keyedAll = keyedAll;
  await release();
  assert.equal(w.charged(id, 'payment'), 0n);
});

test('a release of an unsent Start that is killed on its way through the ledger holds its purchase until the repeat', async t => {
  // Killed after both rows are saved and before the ledger takes either, then between the two settlements of the ledger.
  for (const [cut, left] of [['intents', [full.anchor, full.payment]], ['anchor', [0n, full.payment]]]) {
    const {w, id, killedAt, release} = await unsent(t, {bindAnchor: true}), next = await w.buy('next'), asked = [];
    killedAt(cut);
    await w.start('state', {lane: lane => ({settleStage: (owner, request) => { asked.push(request.settlementId); return lane.settleStage(owner, request); }})});
    const before = w.bytes(), states = () => w.intents(id).map(row => row.state), charged = () => STAGES.map(stage => w.charged(id, stage));
    await w.run();
    assert.deepEqual([states(), charged(), w.bytes()], [['open', 'open'], left, before], cut);
    assert.deepEqual([w.gate(id), w.gate(next)], [UNMATCHED, 'open'], cut);
    // The rows belong to the release, so their IDs are used for no other settlement.
    for (let time = 0; time < 2; time++) assert.deepEqual([await w.run({purchaseId: id}).then(step => step, error => error.code), asked], [undefined, []], cut);
    assert.deepEqual([w.gate(id), w.gate(next), charged(), w.bytes()], [UNMATCHED, 'open', left, before], cut);
    await release();
    assert.equal(await w.run({purchaseId: id}), undefined, cut);
    assert.deepEqual([w.gate(id), w.gate(next), w.gate(), states(), charged()], ['open', 'open', 'open', ['done', 'done'], [0n, 0n]], cut);
    const done = w.bytes();
    await release();
    assert.deepEqual([w.bytes(), STAGES.map(stage => w.record(id, stage).settlements.length), w.spent()], [done, [1, 1], full.anchor + full.payment], cut);
  }
});

test('a stage that may have been sent stays held, also with the open rows of an unsent Start', async t => {
  const sent = (w, id) => w.records(id, 'anchor', SENT, {named: true});
  for (const [name, cut, change, answer, step] of [
    ['the wallet has records of a send', 'intents', sent, undefined, ANCHOR_OPEN],
    ['the same, and the ledger released the stage', 'anchor', sent, undefined, ANCHOR_OPEN],
    ['the journal calls the payment issued', 'intents', (w, id) => w.setPayment(id, 'issued'), 'pending', UNMATCHED],
  ]) {
    const {w, id, killedAt, release} = await unsent(t, {bindAnchor: true}), isIssued = answer === 'pending';
    // No release begins once the journal calls the payment issued, so that is saved after the kill.
    if (!isIssued) await change(w, id);
    killedAt(cut);
    await w.start();
    if (isIssued) await change(w, id);
    await w.run();
    const before = w.bytes();
    assert.deepEqual([await w.run({purchaseId: id}), w.gate(id), w.bytes()], [answer, UNMATCHED, before], name);
    // The repeat ends the mismatch, and what the full run found about the stage still holds the purchase. With a payment that the journal
    // calls issued the repeat is refused, so the open rows hold it.
    if (isIssued) await assert.rejects(release(), {code: 'purchase_release_unproven'}, name);
    else await release();
    assert.deepEqual([await w.run({purchaseId: id}), w.gate(id)], [answer, step], name);
    if (isIssued) assert.deepEqual(w.bytes(), before, name);
  }
});

test('a settlement that stopped before the ledger keeps its ID, so no second one is saved', async t => {
  const w = await world(t), id = await w.buy('one');
  await w.pay(id);
  w.answer = w.verified;
  // The journal saved the open row, and the process stopped before the ledger took it.
  w.ledger.settle = () => { throw Error('stopped'); };
  await w.run();
  const [{settlementId}] = w.intents(id), asked = [];
  // The client's history has grown, so a new decision would have another ID.
  w.ops().record(id, 'setup', {});
  await w.start('state', {lane: lane => ({settleStage: (owner, request) => { asked.push(request.settlementId); return lane.settleStage(owner, request); }})});
  await w.run();
  const before = w.bytes();
  for (let time = 0; time < 2; time++) {
    await w.run({purchaseId: id});
    assert.deepEqual([w.intents(id).map(row => [row.settlementId, row.state]), w.record(id, 'payment').settlements], [[[settlementId, 'open']], []]);
    assert.deepEqual([w.gate(id), w.entry(id).payment, w.charged(id, 'payment'), w.bytes()], [UNMATCHED, 'issued', full.payment, before]);
  }
  assert.deepEqual(asked, [settlementId, settlementId]);
});

test('a Start that sent nothing does not block the buyer after a restart', async t => {
  const {w, id, release} = await unsent(t);
  await release();
  assert.equal(w.spent(), 0n);
  await w.start();
  const before = w.bytes();
  await assert.doesNotReject(w.run(), 'a released Start is no unknown settlement');
  assert.deepEqual([w.gate(), w.gate(id), w.bytes()], ['open', 'open', before]);
  assert.equal(w.gate(await w.buy('next')), 'open');

  // What only looks like it still stops every purchase.
  const files = [w.ledgerFile, w.journalFile], {operation} = w.ports;
  const lookAlikes = {
    'another settlement id': () => { for (const [n, path] of files.entries()) writeFileSync(path, before[n].replaceAll('"unsent:payment:', '"other:payment:')); },
    'a retained part'() {
      const [ledger, journal] = before.map(text => JSON.parse(text)), [day] = Object.keys(ledger.days), record = ledger.keyedReservations.find(row => row.key.includes('payment'));
      ledger.days[day] = '1';
      record.remaining.networkFeeOs = record.settlements[0].retained.networkFeeOs = '1';
      journal.settlementIntents.find(row => row.stage === 'payment').retained.networkFeeOs = '1';
      for (const [n, path] of files.entries()) writeFileSync(path, JSON.stringify([ledger, journal][n]));
    },
    'an open purchase'() { w.ports.operation = asked => asked === id ? {...operation(asked), status: 'agreement_pending'} : operation(asked); },
  };
  for (const [name, change] of Object.entries(lookAlikes)) {
    for (const [n, path] of files.entries()) writeFileSync(path, before[n]);
    change();
    await w.start();
    await assert.rejects(w.run(), withheld, name);
    assert.equal(w.gate(), 'orphan-settlement', name);
    w.ports.operation = operation;
  }

  // A stop between the two releases: this purchase is held until the pair is finished, and no other one.
  const cut = await unsent(t), {settle} = cut.w.ledger;
  let settled = 0;
  cut.w.ledger.settle = (...args) => ++settled === 2 ? stop() : settle.apply(cut.w.ledger, args);
  await assert.rejects(cut.release());
  await cut.w.start();
  await cut.w.run();
  const other = await cut.w.buy('next');
  assert.deepEqual([cut.w.gate(cut.id), cut.w.gate(other)], [UNMATCHED, 'open']);
  await cut.release();
  assert.equal(await cut.w.run({purchaseId: cut.id}), undefined);
  assert.deepEqual([cut.w.gate(cut.id), cut.w.gate(other)], ['open', 'open']);
});

test('a store whose journal names an earlier version keeps its charge and files unchanged', async t => {
  const {w, id} = await unsent(t, {bindAnchor: true}), storeFile = `${w.keystoreRealPath}.purchases.sqlite`;
  const v3 = readFileSync(w.journalFile, 'utf8'), anchorKey = JSON.stringify([id, 'anchor']);
  const files = () => [w.ledgerFile, w.journalFile, storeFile].map(path => readFileSync(path));
  const anchorRecord = () => JSON.parse(readFileSync(w.ledgerFile, 'utf8')).keyedReservations.find(row => row.key === anchorKey);
  const anchorCharge = () => Object.values(anchorRecord().remaining).reduce((sum, part) => sum + BigInt(part), 0n);
  assert.equal(w.readers.operation(id).state.protocol.walletAnchorClaimed, undefined);
  await inScope(w, id, 'anchor', async ({readChecked}) => { assert.deepEqual(await readChecked(), []); });
  assert.deepEqual([anchorCharge(), anchorRecord().released, w.spent()], [full.anchor, false, full.anchor + full.payment]);
  w.close();

  const earlier = {code: 'purchase_journal_unreadable', earlierVersion: true};
  for (const version of [2, 1]) {
    writeFileSync(w.journalFile, JSON.stringify({...JSON.parse(v3), version}));
    const before = files();
    const refused = await (async () => { await w.start(`old-${version}`); await w.run(); })().then(() => null, error => error);
    // Checked before the refusal so a journal that accepts an earlier version fails here, where the charge is freed.
    assert.deepEqual([anchorCharge(), anchorRecord().released, w.spent(), files()], [full.anchor, false, full.anchor + full.payment, before],
      `version ${version}: nothing is freed and ledger, journal and purchase store are unchanged`);
    assert.deepEqual({code: refused?.code, earlierVersion: refused?.earlierVersion}, earlier, `version ${version}`);
    assert.equal(w.gate(), 'run-incomplete', `version ${version}`);
    await assert.rejects(w.open(), earlier, `version ${version}`);
    await assert.rejects(w.buy('next'), `version ${version}`);
    assert.deepEqual([anchorCharge(), anchorRecord().released, w.spent(), files()], [full.anchor, false, full.anchor + full.payment, before], `version ${version}`);
  }

  // Restoring version 3 alone lets the startup check run and release the unclaimed order record.
  writeFileSync(w.journalFile, v3);
  await w.start('v3');
  await w.run();
  assert.deepEqual([w.gate(), w.gate(id), w.charged(id, 'anchor'), w.record(id, 'anchor').settlements.length, w.charged(id, 'payment'), w.spent()],
    ['open', 'open', 0n, 1, full.payment, full.payment]);
  assert.equal(w.gate(await w.buy('next')), 'open');
});
