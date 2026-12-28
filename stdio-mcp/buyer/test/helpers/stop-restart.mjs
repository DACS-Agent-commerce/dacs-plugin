// Each process sees the same files and the same scripted chain, with its own factory and no live grants from another process.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { serialize } from 'node:v8';
import { createFactoryWorld, forget, observed } from './factory-world.mjs';

const child = fileURLToPath(new URL('./stop-restart-child.mjs', import.meta.url));
const STOP = 'STOP in the state folder';
const CLIENT_LIMIT = 3_600_000;

/** Check one stop point in the original process and both restarted processes. */
export async function checkRestart(t, cut) {
  forget();
  let decision;
  const monotonic = () => 0;
  const world = await createFactoryWorld(t, {
    monotonic, openInitial: cut === 'decision',
    onNode(event, w) {
      if (cut === 'order' && event === 'broadcastTx') w.raise(STOP);
      if (cut === 'payment' && event === 'confirmTx' && w.node.confirms === 2) w.node.isLost = true;
    },
    onAnswer(yes, number, w) {
      if (cut === 'decision' && number === 3) { decision = yes; w.raise(STOP); }
    },
  });
  const started = world.clock.now();
  observed.change.createApprovalGuard = (real, options) => {
    const guard = real({ ...options, monotonic });
    if (cut !== 'approval') return guard;
    return { ...guard, async recordApproval2(...args) {
      const result = await guard.recordApproval2(...args);
      world.raise(STOP);
      return result;
    } };
  };
  const call = cut === 'decision' ? null : await world.serverTools({}, { timeout: CLIENT_LIMIT });
  const answer = cut === 'decision' ? await (await world.factory.get()).adapter.buy(world.request)
    : JSON.parse((await call('dacs_buy', world.request)).content[0].text);
  await Promise.all(world.visits);
  assert.equal(world.clock.now(), started);
  const { readers, accountId } = observed.calls.buildPurchaseService[0].made;
  const { purchaseId } = answer;
  assert.ok(purchaseId, JSON.stringify(answer));
  const operation = readers.operation(purchaseId), history = readers.history(purchaseId);
  assert.equal(operation.accountId, accountId);
  assert.equal(operation.id, purchaseId);
  const journal = () => JSON.parse(readFileSync(world.keystorePath + '.purchases.json', 'utf8'));
  const { approvals, useIntents } = journal();
  assert.ok(approvals[purchaseId][1]);
  const sent = cut === 'payment' ? 2 : 1;
  assert.deepEqual([world.sigs.transactions, world.node.confirms, world.node.broadcasts], [sent, sent, sent], JSON.stringify(answer));
  if (cut === 'order') {
    const suspension = operation.state.protocol.sellerSuspension;
    assert.ok(suspension.id);
    assert.equal(suspension.cause, 'writes_stopped');
    assert.equal(history.filter(row => row.type === 'seller_suspended').length, 1);
    assert.equal(answer.outcome.class, 'suspended');
  } else if (cut === 'payment') {
    assert.equal(answer.outcome.class, 'unknown');
    assert.equal(useIntents[purchaseId]['2:payment'].writeState, 'issued');
    assert.ok(history.some(row => row.type === 'payment_handoff'));
    world.raise(STOP);
  } else {
    assert.equal(world.links.length, 3);
    if (cut === 'decision') assert.equal(decision, true);
    assert.equal(operation.status, 'awaiting_approval');
    assert.equal(Boolean(approvals[purchaseId][2]), cut === 'approval');
    assert.ok(!history.some(row => row.type === 'payment_handoff'));
  }
  await call?.close();
  await world.factory?.close();
  const records = await world.records(), reserved = world.reserved(), saved = journal();
  assert.ok(records.some(row => row.state === (cut === 'payment' ? 'dispatch-unknown' : 'dispatch-acknowledged')));
  const payment = reserved.find(row => row.purchaseId === purchaseId && row.stage === 'payment');
  assert.equal(payment.released, false);
  assert.deepEqual(payment.remaining, payment.parts);
  const path = join(world.dir, 'restart.bin');
  writeFileSync(path, serialize({ cut, from: world.saved(), operation, history, accountId }), { mode: 0o600 });
  for (const setting of ['held', 'admitted']) {
    await promisify(execFile)(process.execPath, [child, path], {
      env: { ...process.env, DACS_TEST_FACTORY_SWITCH: setting }, signal: t.signal, timeout: 120_000, killSignal: 'SIGKILL',
    });
    assert.deepEqual(await world.records(), records, setting);
    const current = journal();
    const expected = structuredClone(reserved);
    if (cut === 'order' && setting === 'admitted') {
      // Admission can verify the dispatched order even while seller activity stays stopped.
      const order = expected.find(row => row.purchaseId === purchaseId && row.stage === 'anchor');
      const intents = current.settlementIntents.filter(row => row.key === order.key);
      assert.equal(intents.length, 1);
      const [{ settlementId, historySeq, state, release }] = intents;
      assert.deepEqual([settlementId, state, release], [purchaseId + ':anchor:' + historySeq + ':executed', 'done', true]);
      assert.deepEqual([order.released, order.settlements], [false, []]);
      order.released = true;
      order.revision++;
      order.settlements.push({ id: settlementId, prior: order.remaining, retained: order.parts, released: true, revision: order.revision });
    }
    assert.deepEqual(world.reserved(), expected, setting);
    for (const field of ['approvals', 'useIntents', 'reservations', 'entries'])
      assert.deepEqual(current[field], saved[field], setting + ' ' + field);
  }
}
