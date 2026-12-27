// What a stop, a closed connection or a client that leaves does inside the last checks around a signature and a send. The purchase runs through
// the real server, page, keystore signer and client. Each check asks for the stop, reads the chain and asks for the stop again; the change comes
// at one of these moments. The payment has no cases here, because this version makes none.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createFactoryWorld, forget, observed, settle } from '../helpers/factory-world.mjs';
import { atOrderRecord } from '../helpers/journal-cuts.mjs';

const STOP = 'STOP in the state folder', NOT_READY = 'buyer_operation_refused', UNKNOWN = 'purchase_in_progress';
const read = result => JSON.parse(result.content[0].text), codeOf = ({ code, outcome = { code } }) => outcome.code.text ? JSON.parse(outcome.code.text.split('\n')[1]) : outcome.code, later = () => new Promise(resolve => setTimeout(resolve, 100));
const connection = () => observed.calls.createStepSessionOpener.at(-1).args[0].owner;
/** What happens at the moment of a row. */
const stop = world => { world.raise(STOP); }, disconnect = () => { void connection().close(); }, leave = world => { world.left = world.closeServer(); };
test.beforeEach(forget);

/**
 * Build a world in which `act(world)` runs once, around the stop question number `question` after the landmark `from`: before its answer ('question'),
 * right after it ('answer'), or at the read of the chain that follows it ('read'). The landmark is the 'yes' on the first page, or a record of the order. `answer` is what this question gets in place of the real
 * answer, and `fails` is the record of the order that cannot be written. With `whileOpen` the change comes before the 'yes'.
 */
async function worldWith(t, { from, question, at = 'question', act, answer, fails, whileOpen }) {
  let asked = null, isDone = false;
  const events = [], start = () => { asked = 0; }, run = world => { isDone = true; act?.(world); };
  const world = await createFactoryWorld(t, {
    answer({ number, world }) {
      if (number === 1) { if (whileOpen) { isDone = true; whileOpen(world); } if (from === 'yes') start(); }
      return 'approve';
    },
    onRead(name, world) {
      if (asked !== null) events.push(name === 'getBlockByNumber' ? 'chain' : name);
      if (!isDone && at === 'read' && asked === question) run(world);
    },
    onSigned(kind) { if (asked !== null) events.push(`${kind} signed`); },
  });
  observed.change.createStepSessionOpener = (real, inputs) => real({ ...inputs, stopped() {
    if (asked !== null) { asked++; events.push('stop?'); }
    if (isDone || at === 'read' || asked !== question) return inputs.stopped();
    if (at === 'question') run(world);
    if (answer) return answer();
    const given = inputs.stopped();
    if (at === 'answer') run(world);
    return given;
  } });
  if (from && from !== 'yes') atOrderRecord(t.mock, from, start);
  if (fails) atOrderRecord(t.mock, fails, () => {}, { fails: true });
  return { world, events, isReached: () => isDone };
}

/** Buy once through the server: the code of the answer (null for a client that has left), the signatures (messages, transactions), the calls that reached the node (checks, sends) and the reserved amounts. */
async function buy(world) {
  const call = await world.serverTools(), { value } = await settle(call('dacs_buy', world.request)), answer = value ? read(value) : null;
  await Promise.allSettled([...world.visits, world.left]);
  return { answer, purchaseId: answer?.purchaseId ?? null, left: [answer && codeOf(answer), effectsOf(world), world.reserved().filter(({ released }) => !released).length] };
}
const effectsOf = world => { const { messages, transactions, confirms, broadcasts } = world.effects(); return [messages, transactions, confirms, broadcasts]; };
/** Whether the next pass can have the connection: true, or the code of its refusal. */
async function nextPass() {
  const { code, value } = await settle(Promise.race([connection().acquireConnectionFence(), later().then(() => null)]));
  value?.release();
  return code ?? value !== null;
}
/** The records of one kind in the client's journal: the state and the cause. The server has to be closed. */
const statesOf = (records, wanted) => records.filter(({ kind }) => kind === wanted).map(({ state, cause }) => [state, cause?.code].filter(Boolean).join(' '));

describe('the final checks refuse a changed connection, a stop or a client that has left', () => {
  test('a signature comes right after a stop question, a read of the chain and another stop question', async t => {
    const { world, events } = await worldWith(t, { from: 'yes' });
    await buy(world);
    const before = events.slice(0, events.indexOf('message signed'));
    assert.deepEqual([before.filter(event => event === 'stop?').length, before.slice(-5)], [4, ['stop?', 'chain', 'stop?', 'chain', 'stop?']]);
  });

  // The first signature of a purchase is the message for the seller. Nothing is signed or recorded here. From the 'yes' on both amounts are reserved.
  // A stop, a closed connection or a client that has left leaves them so. After one bad answer the purchase ends as not sent, and that frees them.
  const BEFORE = {
    'F2, the connection closes while the approval page is open': { whileOpen: disconnect, code: NOT_READY, kept: 0 },
    'F3, a stop while the approval page is open': { whileOpen: stop, code: NOT_READY, kept: 0 },
    'F3, the client leaves while the approval page is open': { whileOpen: leave, code: null, kept: 0 },
    'F4, the connection closes during the last read of the chain': { from: 'yes', question: 3, at: 'read', act: disconnect, code: 'wallet_signature_refused' },
    'F13, a stop during the last read of the chain': { from: 'yes', question: 3, at: 'read', act: stop, code: 'wallet_signature_refused' },
    'F14, the client leaves during the last read of the chain': { from: 'yes', question: 3, at: 'read', act: leave, code: null },
    'F14, the client leaves during the last stop question': { from: 'yes', question: 4, act: leave, code: null },
    // The connection is compared once more in the same turn as the signature. A client that leaves here is seen right after the signature, which is then kept back.
    'F14, the client leaves right after the last answer': { from: 'yes', question: 4, at: 'answer', act: leave, code: null, messages: 1, records: ['signed', 'signed-held writes_stopped'] },
    'F16, the connection closes right after the last answer': { from: 'yes', question: 4, at: 'answer', act: disconnect, code: 'wallet_signature_refused' },
    'F18, the last stop question throws': { from: 'yes', question: 4, answer() { throw Error('the check failed'); }, code: 'wallet_signature_refused', kept: 0 },
    'F18, the last stop question gets another value': { from: 'yes', question: 4, answer: () => 'open', code: 'wallet_signature_refused', kept: 0 },
  };
  for (const [name, row] of Object.entries(BEFORE)) test(name, async t => {
    const { world, isReached } = await worldWith(t, row), { left } = await buy(world);
    assert.deepEqual([isReached(), ...left], [true, row.code, [row.messages ?? 0, 0, 0, 0], row.kept ?? 2]);
    const isClosed = [disconnect, leave].includes(row.act ?? row.whileOpen);
    assert.equal(await nextPass(), isClosed ? 'transport_closed' : true, 'the refused pass gives the connection back');
    await world.closeServer();
    assert.deepEqual([statesOf(await world.records(), 'signature'), world.effects().requests], [row.records ?? [], 0], 'the seller got no request');
  });

  // The order is signed once. What was signed stays with the wallet, both amounts stay reserved, and no server sends it later.
  const CONFIRMED = ['signed', 'confirm-started', 'confirm-acknowledged', 'signed', 'dispatch-started'];
  const AFTER = {
    'F5, the connection closes during the read after the signature': { from: 'signed', question: 1, at: 'read', act: disconnect, left: [NOT_READY, [7, 1, 0, 0], 2], order: ['signed', 'signed-held unavailable'], reopened: 'ended_record_unknown' },
    'F6, a stop during the read after the signature': { from: 'signed', question: 1, at: 'read', act: stop, left: [NOT_READY, [7, 1, 0, 0], 2], order: ['signed', 'signed-held writes_stopped'], reopened: 'ended_record_unknown' },
    'F7 and F8, a stop once the intent to send is on record': { from: 'dispatch-started', question: 1, at: 'answer', act: stop, left: [UNKNOWN, [8, 1, 1, 0], 2], order: [...CONFIRMED, 'dispatch-withheld writes_stopped'] },
    'F7 and F8, the connection closes once the intent to send is on record': { from: 'dispatch-started', question: 1, at: 'answer', act: disconnect, left: [UNKNOWN, [8, 1, 1, 0], 2], order: [...CONFIRMED, 'dispatch-withheld transport_closed'] },
    'F9, the refusal of the send cannot be written': { from: 'dispatch-started', question: 1, act: stop, fails: 'dispatch-withheld', left: [UNKNOWN, [8, 1, 1, 0], 2], order: CONFIRMED },
    // This question has to be answered at once, so a promise is no answer.
    'F18, the last stop question before the check by the node gets a promise': { from: 'confirm-started', question: 4, answer: () => Promise.resolve(false), left: ['ended_record_unknown', [7, 1, 0, 0], 2], order: ['signed', 'confirm-started', 'confirm-unknown effect_failed'] },
  };
  for (const [name, row] of Object.entries(AFTER)) test(name, async t => {
    const { world, isReached } = await worldWith(t, row), { purchaseId, left, answer } = await buy(world);
    assert.deepEqual([isReached(), ...left, await nextPass()], [true, ...row.left, row.act === disconnect ? 'transport_closed' : true]);
    await world.closeServer();
    if (row.reopened) assert.deepEqual([answer.status, answer.outcome.class], ['agreement_pending', 'unknown']);
    const before = await world.records(), reserved = world.reserved(), links = world.links.length;
    assert.deepEqual(statesOf(before, 'create'), row.order);

    const call = await world.serverTools();
    for (const isStopped of row.act === stop ? [true, false] : [false]) {
      if (!isStopped) world.clear(STOP);
      for (let round = 0; round < 2; round++) {
        const after = row.reopened ? (isStopped ? UNKNOWN : row.reopened) : row.left[0];
        const again = read(await call('dacs_buy', world.request)), view = read(await call('dacs_purchase_status', { purchaseId }));
        if (row.reopened || after === 'ended_record_unknown') {
          assert.deepEqual([view.status, view.outcome.class], isStopped ? ['agreement_pending', 'unknown'] : ['cancelled', 'readback-only']);
        }
        assert.deepEqual([codeOf(again), again.purchaseId ?? purchaseId, codeOf(view)], [isStopped ? 'writes_stopped' : after, purchaseId, after]);
        // Continuing it by its ID holds an order whose send is unknown, and shows every other one as it is.
        const continued = read(await call('dacs_buy', { purchaseId })), shown = row.left[0] === UNKNOWN ? 'purchase_reconciliation_incomplete' : after;
        assert.deepEqual([codeOf(continued), continued.purchaseId ?? purchaseId], [isStopped ? 'writes_stopped' : shown, purchaseId]);
      }
      await later();
      assert.deepEqual([effectsOf(world), world.links.length], [row.left[1], links], `a new server signs, sends and asks for nothing, stopped: ${isStopped}`);
    }
    await world.closeServer();
    assert.deepEqual([await world.records(), world.reserved()], [before, reserved], 'the records and the amounts are as they were');
  });
});
