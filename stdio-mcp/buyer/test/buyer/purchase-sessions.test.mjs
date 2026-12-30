// The wallet sessions of a purchase that dacs_buy runs, through the real server and the real purchase factory over a scripted node, Directory
// and seller: what each session is given, in which order it ends, and that a sent payment is only read back after a restart.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { createFactoryWorld, observed } from '../helpers/factory-world.mjs';

const { stepFeeCeilings } = await import('../../src/fee-ceilings.mjs');
const { endingTexts } = await import('../../src/outcomes.mjs');

/** A world that notes each wallet session of its purchases. `events` has what happened, each with whether the wallet lock was held by that step. */
async function notedWorld(t, options) {
  const events = [], limits = [], openers = [], earlier = observed.calls.buildPurchaseService?.length ?? 0;
  let journal = null, owner = null;
  const note = name => { events.push(owner && journal.isLive(owner) ? name : name + ' without the lock'); };
  const w = await createFactoryWorld(t, { ...options, onSigned(kind) { note(kind + ' signed'); } });
  observed.change.createKeystoreWalletActions = async (real, settings) => {
    const actions = await real(settings), { lane } = actions;
    journal = actions.journal;
    return { ...actions, lane: { ...lane, async registerStep(lockOwner, step) {
      owner = lockOwner;
      const registration = await lane.registerStep(lockOwner, step);
      note(`${step.stages} registered`);
      return { ...registration, release() { const freed = registration.release(); note(`${step.stages} given back`); return freed; } };
    } } };
  };
  observed.change.createApprovalGuard = (real, ports) => {
    const guard = real(ports);
    return { ...guard, beginStep(...given) { const step = guard.beginStep(...given); return { ...step, end() { const ended = step.end(); note('step ended'); return ended; } }; } };
  };
  observed.change.createStepSessionOpener = (real, inputs) => {
    openers.push(inputs);
    const open = real({ ...inputs, stepFeeCeilings(asked) { limits.push(asked); return inputs.stepFeeCeilings(asked); }, closer: { ...inputs.closer,
      trackStep(session) {
        const release = inputs.closer.trackStep(session);
        note('wallet opened');
        return () => { note(session.wallet.isLocked() ? 'closed wallet let go' : 'open wallet let go'); release(); };
      },
      enterPass() { const leave = inputs.closer.enterPass(); note('pass begun'); return () => { leave(); note('pass over'); }; } } });
    return open;
  };
  return { w, events, limits, openers, service: () => observed.calls.buildPurchaseService[earlier].made, isLive: () => Boolean(owner && journal.isLive(owner)) };
}

/** The events of each session, from the registration of its stages until it gives them back. What lies outside a session is a list of its own. */
function sessionsOf(events) {
  const sessions = [], outside = [];
  let current = null;
  for (const event of events) {
    if (event.includes(' registered')) sessions.push(current = []);
    (current ?? outside).push(event);
    if (event.includes(' given back')) current = null;
  }
  return { sessions, outside, isOpen: current !== null };
}
const END = ['pass over', 'closed wallet let go', 'step ended'], only = (events, name) => events.filter(event => event === name).length;

// The third page asks for the payment, before its session. The fourth asks for the exact transfer, inside of it.
for (const [name, declined, end, stages, sent] of [
  ['a paid purchase runs each paid stage in one wallet session', null, 'settled_verified', ['anchor', 'payment'], 2],
  ['a payment declined before its session opens no wallet for it', 3, 'order_recorded_never_paid', ['anchor'], 1],
  ['a transfer declined inside the payment session signs no transaction', 4, 'order_recorded_never_paid', ['anchor', 'payment'], 1],
]) {
  test(`${name}, and each session ends in the same order under its lock`, async t => {
    const { w, events, limits, openers, service, isLive } = await notedWorld(t, { answer: ({ number }) => number === declined ? 'deny' : 'approve' });
    const { structuredContent: view } = await (await w.serverTools())('dacs_buy', w.request);
    await Promise.allSettled(w.visits);
    assert.deepEqual([view.status, w.links.length], [end, declined ?? 4], inspect(view));

    if (declined) assert.deepEqual([view.outcome.code, view.outcome.cause], [end, 'approval_declined']);
    const { sessions, outside, isOpen } = sessionsOf(events);
    assert.deepEqual([sessions.length, outside, isOpen, isLive()], [stages.length, [], false, false], inspect(events));
    assert.deepEqual(events.filter(event => event.endsWith('without the lock')), []);
    // Everything that a session signs lies between its opening and its end, and nothing comes after its wallet was closed.
    for (const [index, session] of sessions.entries()) {
      const stage = stages[index];
      assert.deepEqual([session.slice(0, 2), session.slice(-4)], [[`${stage} registered`, 'wallet opened'], [...END, `${stage} given back`]], inspect(session));
      assert.deepEqual([only(session, 'wallet opened'), only(session, 'closed wallet let go'), only(session, 'transaction signed')], [1, 1, index < sent ? 1 : 0], stage);
      assert.equal(only(session, 'pass begun'), only(session, 'pass over'));
    }
    assert.ok(only(sessions[0], 'pass begun') > 1, 'the Agreement and its order record are signed in passes of one session');
    const { transactions, confirms, broadcasts } = w.effects();
    assert.deepEqual([transactions, confirms, broadcasts], [sent, sent, sent]);

    // Each session asks the server's own calculation for its limits. Only the payment brings its price and its saved purchase.
    assert.deepEqual([openers.length, openers[0].stepFeeCeilings === stepFeeCeilings], [1, true]);
    assert.equal(openers[0].readOperation, service().readers.operation);
    assert.deepEqual(limits.map(asked => [asked.stages, asked.operation?.id]), stages.map(stage => [[stage], stage === 'payment' ? view.purchaseId : undefined]));
    const paying = limits[1];
    if (paying) assert.equal(paying.priceOs, BigInt(paying.operation.terms.price.amountOs));
  });
}

test('a declined payment page is answered with the text of the server, which names the reserved amount once, and the amount stays reserved', async t => {
  const w = await createFactoryWorld(t, { answer: ({ number }) => number === 3 ? 'deny' : 'approve' }), tools = await w.serverTools();
  const { structuredContent: view } = await tools('dacs_buy', w.request);
  await Promise.allSettled(w.visits);
  // The seller has the recorded order. A text of the server is a plain string here, and any other text would be an envelope.
  const { purchaseId } = view, ended = endingTexts(purchaseId)[1], timesNamed = text => text.match(/amount reserved|reserved amount/g)?.length;
  const message = `${ended} The order fee counts toward the daily limit for the day it was reserved. The amount reserved for payment still counts toward the limit for the day it was reserved.`;
  assert.equal(view.message, message);
  assert.equal(timesNamed(view.message), 1);
  assert.deepEqual([view.status, view.next, view.labels.status], ['order_recorded_never_paid', 'none', ended]);
  assert.deepEqual(view.outcome, { class: 'readback-only', code: 'order_recorded_never_paid', cause: 'approval_declined', retry: 'none', transportInvoked: null });

  const rows = w.reserved(), effects = w.effects();
  assert.deepEqual(rows.map(({ stage, released, settlements }) => [stage, released, settlements]), [['anchor', false, []], ['payment', false, []]]);
  assert.equal(rows[1].remaining.priceOs, 2_500_000_000n);
  for (const { parts, remaining } of rows) assert.deepEqual(remaining, parts);
  assert.deepEqual([w.links.length, effects.transactions, effects.confirms, effects.broadcasts], [3, 1, 1, 1]);

  // Later answers name it once too, and change nothing.
  for (const [tool, args] of [['dacs_purchase_status', { purchaseId }], ['dacs_buy', w.request]]) {
    const { structuredContent: later } = await tools(tool, args);
    assert.deepEqual([later.purchaseId, later.status, later.message, timesNamed(later.message)], [purchaseId, view.status, message, 1], tool);
  }
  assert.deepEqual([w.reserved(), w.effects(), w.links.length], [rows, effects, 3]);
});

test('after a restart dacs_buy only reads a sent payment back: no wallet session, page, signature or send, and its amount is settled once', async t => {
  let isHidden = false;
  const { w, events } = await notedWorld(t, {
    onNode(event, world) { if (event === 'broadcastTx' && world.node.broadcasts === 2) isHidden = true; },
    onRead(name) { if (isHidden && ['getTransactionStatus', 'getTxByHash'].includes(name)) throw new TypeError('fetch failed'); },
  });
  const buy = async () => (await (await w.serverTools())('dacs_buy', w.request)).structuredContent;
  const paymentOf = id => w.reserved().find(row => row.purchaseId === id && row.stage === 'payment'), ledger = () => readFileSync(`${w.keystorePath}.purchase-budget/spend-ledger.json`, 'utf8');
  const sent = await buy();
  await Promise.allSettled(w.visits);
  assert.deepEqual([sent.outcome.class, w.effects().transactions, w.effects().broadcasts], ['unknown', 2, 2], inspect(sent));
  const id = sent.purchaseId, effects = () => ({ ...w.effects(), requests: null }), left = effects(), links = w.links.length, kept = paymentOf(id);
  const untouched = () => assert.deepEqual([effects(), w.links.length, events], [left, links, []]);
  assert.ok(events.length > 0);
  events.length = 0;

  // The node still hides it, so its amount stays reserved as it was.
  await w.closeServer();
  const hidden = await buy();
  assert.deepEqual([hidden.purchaseId, hidden.outcome.class], [id, 'unknown'], inspect(hidden));
  assert.deepEqual(paymentOf(id), kept);
  untouched();

  await w.closeServer();
  isHidden = false;
  const shown = await buy(), settled = paymentOf(id), saved = ledger();
  assert.deepEqual([shown.purchaseId, shown.status], [id, 'settled_verified'], inspect(shown));
  assert.deepEqual([settled.settlements.length, settled.settlements[0].retained], [1, settled.parts]);
  untouched();

  await w.closeServer();
  assert.deepEqual([(await buy()).status, ledger()], ['settled_verified', saved]);
  untouched();
});
